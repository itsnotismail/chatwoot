require 'rails_helper'

# Comvor::MetaSignature, driven through the two webhook addresses. The bodies
# are sent as raw bytes, as Meta does.
RSpec.describe 'Comvor: signature of Meta webhooks', type: :request do
  before do
    InstallationConfig.where(name: secrets.keys).delete_all
    GlobalConfig.clear_cache
    %i[info warn].each { |level| allow(Rails.logger).to receive(level) { |line = nil| logged[level] << line.to_s } }
  end

  after { GlobalConfig.clear_cache }

  let(:logged) { { info: [], warn: [] } }
  let(:secrets) { { 'INSTAGRAM_APP_SECRET' => 'ig-secret', 'FB_APP_SECRET' => 'fb-secret', 'WHATSAPP_APP_SECRET' => 'wa-secret' } }
  let(:positions) { {} }
  let(:settings) { secrets.transform_keys(&:to_sym).merge(positions) }

  def sign(body, secret)
    "sha256=#{OpenSSL::HMAC.hexdigest('SHA256', secret, body)}"
  end

  # `after_reply` collects what Puma would run after sending the answer. Without
  # it the test request behaves like a server that does not know this.
  def deliver(path, body, signature = nil, after_reply: nil)
    headers = { 'CONTENT_TYPE' => 'application/json', 'rack.after_reply' => after_reply }.compact
    headers['HTTP_X_HUB_SIGNATURE_256'] = signature if signature
    with_modified_env(settings) { post path, params: body, headers: headers }
  end

  def run(callbacks)
    with_modified_env(settings) { callbacks.each(&:call) }
  end

  def log_lines(level)
    logged[level].grep(/META_SIGNATURE/)
  end

  def let_the_lookup_fail
    [[Channel::Instagram, :where], [Channel::Whatsapp, :find_by]].each do |model, method|
      allow(model).to receive(method).and_raise(ActiveRecord::QueryCanceled)
    end
  end

  shared_examples 'a signed webhook' do |kind:, setting:, secret:|
    before { channel } # creating it queues jobs of its own

    context 'when on' do
      let(:positions) { { setting => 'on' } }

      it 'takes an event with the right signature' do
        expect { deliver(path, body, sign(body, secret)) }.to have_enqueued_job(job)
        expect(response).to have_http_status(:ok)
      end

      it 'refuses a wrong signature before anything is queued, and logs it without content' do
        expect { deliver(path, body, sign(body, 'guess')) }.not_to have_enqueued_job
        expect(response).to have_http_status(:unauthorized)
        expect(log_lines(:warn)).to contain_exactly(
          a_string_including("kind=#{kind} channel=#{channel.id} position=on result=wrong", 'outcome=refused')
        )
        expect(log_lines(:warn).join).not_to match(/hello|guess|#{secret}|sha256/)
      end

      it 'refuses a missing signature' do
        expect { deliver(path, body) }.not_to have_enqueued_job
        expect(response).to have_http_status(:unauthorized)
        expect(log_lines(:warn)).to contain_exactly(a_string_including('result=missing', 'outcome=refused'))
      end

      it "refuses a right signature by somebody else's app" do
        expect { deliver(path, body, sign(body, 'another-app-secret')) }.not_to have_enqueued_job
        expect(response).to have_http_status(:unauthorized)
      end

      it 'refuses a changed body' do
        signature = sign(body, secret)
        expect { deliver(path, body.sub('hello', 'hallo'), signature) }.not_to have_enqueued_job
        expect(response).to have_http_status(:unauthorized)
      end

      it 'checks the bytes that arrived, not the same content in another spelling' do
        escaped = body.sub('hello', '\u00e4\u00f6 \/')
        plain = body.sub('hello', 'äö /')
        expect(JSON.parse(escaped)).to eq(JSON.parse(plain))

        expect { deliver(path, escaped, sign(escaped, secret)) }.to have_enqueued_job(job)
        expect { deliver(path, escaped, sign(plain, secret)) }.not_to have_enqueued_job
        expect(response).to have_http_status(:unauthorized)
      end

      it 'refuses the bare digest and the old SHA1 form' do
        [sign(body, secret).delete_prefix('sha256='), "sha1=#{OpenSSL::HMAC.hexdigest('SHA1', secret, body)}"].each do |signature|
          expect { deliver(path, body, signature) }.not_to have_enqueued_job
          expect(response).to have_http_status(:unauthorized)
        end
      end

      it 'does not wait for the database to take a signed event' do
        after_reply = []
        let_the_lookup_fail
        expect { deliver(path, body, sign(body, secret), after_reply: after_reply) }.to have_enqueued_job(job)
        expect(response).to have_http_status(:ok)
        expect { run(after_reply) }.not_to raise_error
      end

      it 'answers 500 when it cannot find out who an unsigned event is for, so that Meta sends again' do
        let_the_lookup_fail
        expect { deliver(path, body, sign(body, 'guess')) }.not_to have_enqueued_job
        expect(response).to have_http_status(:internal_server_error)
        expect(log_lines(:warn)).to be_empty
      end

      context 'without a known secret' do
        let(:settings) { positions }

        it 'lets the event through and logs it' do
          expect { deliver(path, body, sign(body, 'guess')) }.to have_enqueued_job(job)
          expect(response).to have_http_status(:ok)
          expect(log_lines(:warn)).to contain_exactly(a_string_including('result=no_secret', 'outcome=let_through'))
        end
      end
    end

    context 'when it only reports' do
      let(:positions) { { setting => 'report' } }

      it 'lets a wrong signature through and says it would be refused' do
        expect { deliver(path, body, sign(body, 'guess')) }.to have_enqueued_job(job)
        expect(response).to have_http_status(:ok)
        expect(log_lines(:warn)).to contain_exactly(a_string_including('position=report result=wrong', 'outcome=would_refuse'))
      end

      it 'says which app signed a good event' do
        deliver(path, body, sign(body, secret))
        expect(log_lines(:info)).to contain_exactly(a_string_including('result=ok signer=', 'outcome=let_through'))
      end

      it 'has queued the event and answered before it checks' do
        after_reply = []
        expect { deliver(path, body, sign(body, 'guess'), after_reply: after_reply) }.to have_enqueued_job(job)
        expect(response).to have_http_status(:ok)
        expect(log_lines(:warn)).to be_empty

        run(after_reply)
        expect(log_lines(:warn)).to contain_exactly(a_string_including("channel=#{channel.id}", 'outcome=would_refuse'))
      end

      it 'has queued the event before it checks on a server without that step' do
        # like Rack::Timeout's, no StandardError, so nothing here rescues it
        allow(OpenSSL::HMAC).to receive(:hexdigest).and_raise(Class.new(Exception)) # rubocop:disable Lint/InheritException
        expect { deliver(path, body, 'sha256=x') }.to have_enqueued_job(job)
      end

      it 'lets the event through when the lookup fails, and says that it was not checked' do
        allow(Rails.logger).to receive(:error)
        let_the_lookup_fail
        expect { deliver(path, body, 'sha256=x') }.to have_enqueued_job(job)
        expect(response).to have_http_status(:ok)
        expect(log_lines(:warn)).to be_empty
        expect(Rails.logger).to have_received(:error).with(a_string_including('not checked', 'QueryCanceled'))
      end

      it 'lets the event through when the check itself fails' do
        allow(OpenSSL::HMAC).to receive(:hexdigest).and_raise('broken')
        expect { deliver(path, body, 'sha256=x') }.to have_enqueued_job(job)
        expect(response).to have_http_status(:ok)
      end
    end

    [nil, 'off', 'yes'].each do |value|
      context "when the setting is #{value.inspect}" do
        let(:positions) { { setting => value } }

        it 'checks nothing' do
          expect(OpenSSL::HMAC).not_to receive(:hexdigest)
          expect { deliver(path, body) }.to have_enqueued_job(job)
          expect(response).to have_http_status(:ok)
        end
      end
    end
  end

  describe 'Instagram' do
    let(:path) { '/webhooks/instagram' }
    let(:job) { Webhooks::InstagramEventsJob }
    let(:login_channel) { create(:channel_instagram, instagram_id: 'ig-login') }
    let(:page_channel) { create(:channel_instagram_fb_page, instagram_id: 'ig-page') }
    let(:body) { event_body(channel.instagram_id) }

    before { stub_request(:post, %r{\Ahttps://graph\.(facebook|instagram)\.com/}) }

    def entry(recipient)
      { id: recipient, messaging: [{ sender: { id: 'customer' }, recipient: { id: recipient }, message: { mid: 'm1', text: 'hello' } }] }
    end

    def event_body(*recipients)
      { object: 'instagram', entry: recipients.map { |recipient| entry(recipient) } }.to_json
    end

    context 'with a direct login' do
      let(:channel) { login_channel }

      it_behaves_like 'a signed webhook', kind: :instagram_login, setting: :COMVOR_META_SIGNATURE_INSTAGRAM_LOGIN, secret: 'ig-secret'

      it 'also takes the secret of our Meta app' do
        settings[:COMVOR_META_SIGNATURE_INSTAGRAM_LOGIN] = 'on'
        expect { deliver(path, body, sign(body, 'fb-secret')) }.to have_enqueued_job(job)
        expect(log_lines(:info)).to include(a_string_including('signer=FB_APP_SECRET'))
      end

      it 'does not take the empty secret of an app that is not set up' do
        settings[:COMVOR_META_SIGNATURE_INSTAGRAM_LOGIN] = 'on'
        settings.delete(:FB_APP_SECRET)
        expect { deliver(path, body, sign(body, '')) }.not_to have_enqueued_job(job)
        expect(response).to have_http_status(:unauthorized)
      end

      it 'finds the channel wherever the job finds it' do
        settings[:COMVOR_META_SIGNATURE_INSTAGRAM_LOGIN] = 'on'
        event = entry(channel.instagram_id)[:messaging].first
        other = entry('unknown')[:messaging].first
        echo = { sender: { id: 'ig-login' }, recipient: { id: 'customer' }, message: { mid: 'm1', text: 'hello', is_echo: true } }
        [{ standby: [event] }, { messaging: [other, event] }, { messaging: [echo] }].each do |part|
          expect { deliver(path, { object: 'instagram', entry: [part] }.to_json) }.not_to have_enqueued_job
          expect(response).to have_http_status(:unauthorized)
        end
      end

      it 'refuses an id that is not one' do
        settings[:COMVOR_META_SIGNATURE_INSTAGRAM_LOGIN] = 'on'
        [['ig-login'], { x: 1 }, nil].each do |id|
          expect { deliver(path, event_body(id)) }.not_to have_enqueued_job
          expect(response).to have_http_status(:unauthorized)
        end
      end

      it 'counts for the direct login alone when a page has the same account, as in the job' do
        create(:channel_instagram_fb_page, instagram_id: 'ig-login')
        settings[:COMVOR_META_SIGNATURE_INSTAGRAM_PAGE] = 'on'
        expect { deliver(path, body) }.to have_enqueued_job(job)
        expect(response).to have_http_status(:ok)
      end

      it "checks Meta's test event, which upstream stores in the newest channel" do
        settings[:COMVOR_META_SIGNATURE_INSTAGRAM_LOGIN] = 'on'
        test_body = { object: 'instagram', entry: [{ id: '0', changes: [{ field: 'messages', value: {} }] }] }.to_json
        expect { deliver(path, test_body) }.not_to have_enqueued_job
        expect { deliver(path, test_body, sign(test_body, 'ig-secret')) }.to have_enqueued_job(job)
      end
    end

    context 'when connected through a Facebook page' do
      let(:channel) { page_channel }

      it_behaves_like 'a signed webhook', kind: :instagram_page, setting: :COMVOR_META_SIGNATURE_INSTAGRAM_PAGE, secret: 'fb-secret'

      it 'does not follow the position of the direct login' do
        settings[:COMVOR_META_SIGNATURE_INSTAGRAM_LOGIN] = 'on'
        expect { deliver(path, body) }.to have_enqueued_job(job)
        expect(response).to have_http_status(:ok)
      end

      it 'keeps to its own position, report, next to a direct login that is on' do
        settings[:COMVOR_META_SIGNATURE_INSTAGRAM_LOGIN] = 'on'
        settings[:COMVOR_META_SIGNATURE_INSTAGRAM_PAGE] = 'report'
        expect { deliver(path, body) }.to have_enqueued_job(job)
        expect(log_lines(:warn)).to contain_exactly(a_string_including('kind=instagram_page', 'position=report', 'outcome=would_refuse'))
      end

      it 'refuses an unsigned event that also carries one for a stricter kind' do
        login_channel
        settings[:COMVOR_META_SIGNATURE_INSTAGRAM_LOGIN] = 'on'
        channel
        expect { deliver(path, event_body('ig-page', 'ig-login')) }.not_to have_enqueued_job
        expect(response).to have_http_status(:unauthorized)
      end

      describe 'a full batch of 1,000 events' do
        let(:strangers) { (1..999).map { |number| "u#{number}" } }

        before do
          login_channel
          channel
          settings[:COMVOR_META_SIGNATURE_INSTAGRAM_LOGIN] = 'on'
        end

        def lookups(&)
          count = 0
          counter = ->(*, payload) { count += 1 if payload[:sql].match?(/FROM "channel_(instagram|facebook_pages)"/) }
          ActiveSupport::Notifications.subscribed(counter, 'sql.active_record', &)
          count
        end

        it 'does not count for a kind it has no event for' do
          batch = event_body(*strangers, 'ig-page')
          expect { deliver(path, batch, sign(batch, 'secret-we-do-not-know')) }.to have_enqueued_job(job)
          expect(response).to have_http_status(:ok)
        end

        it 'is refused for its last event, after one lookup for each kind' do
          batch = event_body(*strangers, 'ig-login')
          expect(lookups { deliver(path, batch) }).to eq(2)
          expect(response).to have_http_status(:unauthorized)
        end
      end

      it 'refuses an unsigned event with a part that cannot be read' do
        settings[:COMVOR_META_SIGNATURE_INSTAGRAM_PAGE] = 'on'
        channel
        broken = { object: 'instagram', entry: [entry('ig-page'), { messaging: ['x'] }] }.to_json
        expect { deliver(path, broken) }.not_to have_enqueued_job
        expect(response).to have_http_status(:unauthorized)
      end
    end
  end

  describe 'WhatsApp' do
    let(:embedded) { whatsapp({ 'source' => 'embedded_signup' }) }
    let(:manual) { whatsapp({ 'source' => nil }) } # the key keeps the factory from making it an embedded one
    let(:path) { "/webhooks/whatsapp/#{channel.phone_number}" }
    let(:job) { Webhooks::WhatsappEventsJob }
    let(:body) { event_body(channel) }

    before { stub_request(:any, %r{\Ahttps://graph\.facebook\.com/}).to_return(status: 200, body: '{}') }

    def whatsapp(config, provider: 'whatsapp_cloud')
      create(:channel_whatsapp, provider: provider, provider_config: config, sync_templates: false, validate_provider_config: false)
    end

    def event_body(channel)
      value = {
        metadata: { display_phone_number: channel.phone_number.delete('+'), phone_number_id: channel.provider_config['phone_number_id'] },
        messages: [{ from: '9600000000', id: 'wamid.1', type: 'text', text: { body: 'hello' } }]
      }
      { object: 'whatsapp_business_account', entry: [{ id: 'waba', changes: [{ field: 'messages', value: value }] }] }.to_json
    end

    context 'with embedded signup' do
      let(:channel) { embedded }

      it_behaves_like 'a signed webhook', kind: :whatsapp_embedded, setting: :COMVOR_META_SIGNATURE_WHATSAPP_EMBEDDED, secret: 'wa-secret'

      it 'goes by the number in the body, as the job does, not by the address' do
        settings[:COMVOR_META_SIGNATURE_WHATSAPP_EMBEDDED] = 'on'
        address = "/webhooks/whatsapp/#{manual.phone_number}"
        body
        expect { deliver(address, body) }.not_to have_enqueued_job
        expect(response).to have_http_status(:unauthorized)
      end
    end

    context 'with a typed key' do
      let(:channel) { manual }

      before { settings[:COMVOR_META_SIGNATURE_WHATSAPP_MANUAL] = 'on' }

      it "lets the signature of the merchant's own app through, since we cannot check it" do
        expect { deliver(path, body, sign(body, 'merchant-secret')) }.to have_enqueued_job(job)
        expect(log_lines(:warn)).to contain_exactly(a_string_including('kind=whatsapp_manual', 'result=no_secret', 'outcome=let_through'))
      end

      it 'does not call it wrong when the lookup fails and the other kind is on' do
        settings[:COMVOR_META_SIGNATURE_WHATSAPP_EMBEDDED] = 'on'
        body
        let_the_lookup_fail
        expect { deliver(path, body, sign(body, 'merchant-secret')) }.not_to have_enqueued_job
        expect(response).to have_http_status(:internal_server_error)
        expect(log_lines(:warn)).to be_empty
      end

      it 'sees when our own app signed' do
        deliver(path, body, sign(body, 'wa-secret'))
        expect(log_lines(:info)).to include(a_string_including('kind=whatsapp_manual', 'result=ok signer=WHATSAPP_APP_SECRET'))
      end
    end

    it 'leaves 360dialog, which is not Meta, alone' do
      channel = whatsapp({ 'api_key' => 'key' }, provider: 'default')
      settings[:COMVOR_META_SIGNATURE_WHATSAPP_EMBEDDED] = 'on'
      expect { deliver("/webhooks/whatsapp/#{channel.phone_number}", { messages: [] }.to_json) }.to have_enqueued_job(job)
    end

    it 'leaves the token check of the address as it is' do
      settings[:COMVOR_META_SIGNATURE_WHATSAPP_EMBEDDED] = 'on'
      channel = embedded
      with_modified_env(settings) do
        get "/webhooks/whatsapp/#{channel.phone_number}",
            params: { 'hub.challenge' => '42', 'hub.verify_token' => channel.provider_config['webhook_verify_token'] }
      end
      expect(response.body).to include('42')
    end
  end

  it 'answers 500 when it is on and the check itself fails, so that Meta sends again' do
    stub_request(:post, %r{\Ahttps://graph\.instagram\.com/})
    create(:channel_instagram, instagram_id: 'ig-login')
    settings[:COMVOR_META_SIGNATURE_INSTAGRAM_LOGIN] = 'on'
    allow(GlobalConfigService).to receive(:load).and_raise('no database')
    body = { object: 'instagram', entry: [{ messaging: [{ sender: { id: 'c' }, recipient: { id: 'ig-login' }, message: {} }] }] }.to_json
    expect { deliver('/webhooks/instagram', body, 'sha256=x') }.not_to have_enqueued_job(Webhooks::InstagramEventsJob)
    expect(response).to have_http_status(:internal_server_error)
  end
end
