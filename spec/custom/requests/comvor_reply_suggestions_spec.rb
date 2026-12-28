# frozen_string_literal: true

# The dashboard's suggestion card calls the fork, and the fork calls
# comvor-api with the shared secret and who is signed in. comvor-api believes
# what this proxy says about who pressed, so every part of that comes from the
# session and the database, never from the request.
require 'rails_helper'

RSpec.describe 'Comvor: reply suggestions proxy', type: :request do
  let(:secret) { 'portal-fork-shared-secret-for-specs' }
  let(:portal) { 'https://portal.example.test' }
  let(:account) { create(:account) }
  let(:inbox) { create(:inbox, account: account) }
  let(:agent) { create(:user, account: account, role: :agent) }
  let(:administrator) { create(:user, account: account, role: :administrator) }
  let(:conversation) { create(:conversation, account: account, inbox: inbox) }
  let(:headers) { agent.create_new_auth_token }
  let(:card_url) { "/api/v1/accounts/#{account.id}/conversations/#{conversation.display_id}" }
  let(:api_url) { "#{portal}/api/v1/internal/fork/accounts/#{account.id}/conversations/#{conversation.display_id}" }

  around do |example|
    with_modified_env(PORTAL_FORK_SHARED_SECRET: secret, COMVOR_PORTAL_API_URL: portal) { example.run }
  end

  before { create(:inbox_member, inbox: inbox, user: agent) }

  def fixture(name)
    Rails.root.join('spec/fixtures/comvor_suggestions', "#{name}.json").read
  end

  def identity(user, role:, assigned:)
    { 'X-Comvor-Portal-Secret' => secret, 'X-Comvor-User-Id' => user.id.to_s,
      'X-Comvor-User-Role' => role, 'X-Comvor-Assigned' => assigned }
  end

  def stub_card(status: 200, body: fixture('none'), **)
    stub_request(:get, "#{api_url}/suggestion").to_return(status: status, body: body, **)
  end

  def stub_press(action, status: 202, body: fixture('send_202'))
    stub_request(:post, "#{api_url}/suggestions/41/#{action}").to_return(status: status, body: body)
  end

  def show(with: headers)
    get "#{card_url}/suggestion", headers: with
  end

  def press(action, params = {}, with: headers)
    post "#{card_url}/suggestions/41/#{action}", params: params, headers: with, as: :json
  end

  def forwarded_body(action, params)
    sent = nil
    stub_press(action).with { |request| sent = JSON.parse(request.body) }
    press(action, params)
    sent
  end

  def expect_unavailable
    expect(response).to have_http_status(:service_unavailable)
    expect(response.parsed_body).to eq('error' => 'unavailable')
  end

  def expect_no_request
    expect(a_request(:any, /portal\.example\.test/)).not_to have_been_made
  end

  describe 'reading the card' do
    it 'asks comvor-api with the secret, the signed-in user, their role and whether someone is assigned' do
      stub = stub_card(body: fixture('ready_reply')).with(headers: identity(agent, role: 'agent', assigned: 'false'))

      show

      expect(stub).to have_been_requested.once
      expect(response).to have_http_status(:ok)
      expect(response.body).to eq(fixture('ready_reply'))
      expect(response.media_type).to eq('application/json')
      expect(response.headers['Cache-Control']).to eq('no-store')
    end

    it 'says administrator for an administrator, who needs no inbox membership' do
      stub = stub_card.with(headers: identity(administrator, role: 'administrator', assigned: 'false'))

      show(with: administrator.create_new_auth_token)

      expect(stub).to have_been_requested
      expect(response).to have_http_status(:ok)
    end

    it 'says assigned when a person is assigned' do
      conversation.update!(assignee: agent)
      stub = stub_card.with(headers: identity(agent, role: 'agent', assigned: 'true'))

      show

      expect(stub).to have_been_requested
    end

    it 'ignores every claim the request makes about who is asking' do
      stub = stub_card.with(headers: identity(agent, role: 'agent', assigned: 'false'))
      claims = { 'X-Comvor-User-Id' => administrator.id.to_s, 'X-Comvor-User-Role' => 'administrator',
                 'X-Comvor-Assigned' => 'true', 'X-Comvor-Portal-Secret' => 'forged' }

      get "#{card_url}/suggestion?user_id=#{administrator.id}&role=administrator&assigned=true", headers: headers.merge(claims)

      expect(stub).to have_been_requested
    end

    it "takes the account and the conversation from the database, not from the request's spelling or parameters" do
      stub = stub_card

      get "/api/v1/accounts/0#{account.id}/conversations/0#{conversation.display_id}/suggestion?account_id=999&conversation_id=999", headers: headers

      expect(stub).to have_been_requested.once
      expect(response).to have_http_status(:ok)
    end

    it 'keeps non-ASCII text byte for byte' do
      stub_card(body: fixture('ready_reply_dhivehi_unchecked'))

      show

      expect(response.body.dup.force_encoding('UTF-8')).to eq(fixture('ready_reply_dhivehi_unchecked'))
    end

    it "works with a user's own access token" do
      stub = stub_card.with(headers: identity(agent, role: 'agent', assigned: 'false'))

      show(with: { api_access_token: agent.access_token.token })

      expect(stub).to have_been_requested
      expect(response).to have_http_status(:ok)
    end
  end

  # The browser shows a customer's message before comvor-api has it, so the api
  # is told which one is the newest, on a read and on a send.
  describe 'the newest customer message' do
    let(:newest_headers) { %w[X-Comvor-Newest-Message-Id X-Comvor-Newest-Message-At] }

    def message(**attributes)
      create(:message, account: account, inbox: inbox, conversation: conversation, **attributes)
    end

    def sent_headers(with: {})
      sent = []
      capture = ->(request) { sent << request.headers.slice(*newest_headers) }
      stub_card.with(&capture)
      stub_press('send').with(&capture)
      show(with: headers.merge(with))
      press('send', {}, with: headers.merge(with))
      sent
    end

    it 'is the incoming one with the highest id, with its time in whole seconds' do
      message(message_type: :incoming, created_at: Time.zone.at(1_900_000_000))
      newest = message(message_type: :incoming, created_at: Time.zone.at(1_800_000_000.9))
      message(message_type: :outgoing)
      message(message_type: :activity)
      create(:message, message_type: :incoming)

      expect(sent_headers).to eq([{ 'X-Comvor-Newest-Message-Id' => newest.id.to_s, 'X-Comvor-Newest-Message-At' => '1800000000' }] * 2)
    end

    it 'is the last of several that came one after the other' do
      messages = Array.new(3) { |minute| message(message_type: :incoming, created_at: (10 - minute).minutes.ago) }

      expect(sent_headers.pluck('X-Comvor-Newest-Message-Id')).to eq([messages.last.id.to_s] * 2)
    end

    it 'is never one of another chat of the account' do
      newest = message(message_type: :incoming)
      create(:message, account: account, inbox: inbox, conversation: create(:conversation, account: account, inbox: inbox), message_type: :incoming)

      expect(sent_headers.pluck('X-Comvor-Newest-Message-Id')).to eq([newest.id.to_s] * 2)
    end

    it 'is never a private one, which comvor-api does not get' do
      newest = message(message_type: :incoming)
      message(message_type: :incoming, private: true)

      expect(sent_headers.pluck('X-Comvor-Newest-Message-Id')).to eq([newest.id.to_s] * 2)
    end

    it 'is left out when there is none' do
      message(message_type: :outgoing)

      expect(sent_headers).to eq([{}, {}])
    end

    it 'is never what the browser says' do
      forged = { 'X-Comvor-Newest-Message-Id' => '1', 'X-Comvor-Newest-Message-At' => '1' }
      expect(sent_headers(with: forged)).to eq([{}, {}])

      newest = message(message_type: :incoming)
      WebMock.reset!
      expect(sent_headers(with: forged).pluck('X-Comvor-Newest-Message-Id')).to eq([newest.id.to_s] * 2)
    end

    it 'is not told with the other presses' do
      message(message_type: :incoming)
      sent = nil
      stub_press('dismiss', status: 204, body: '').with { |request| sent = request.headers }

      press('dismiss')

      expect(sent.keys & newest_headers).to be_empty
    end
  end

  describe 'pressing a button' do
    it 'forwards a send with the server-side identity and passes the 202 on' do
      conversation.update!(assignee: administrator)
      stub = stub_press('send').with(headers: identity(agent, role: 'agent', assigned: 'true')
                                                .merge('Content-Type' => 'application/json'))

      press('send')

      expect(stub).to have_been_requested.once
      expect(response).to have_http_status(:accepted)
      expect(response.parsed_body).to eq('state' => 'sending')
    end

    it 'passes a 409 card state on unchanged' do
      stub_press('send', status: 409, body: fixture('send_409_stale'))

      press('send')

      expect(response).to have_http_status(:conflict)
      expect(response.body).to eq(fixture('send_409_stale'))
    end

    it "passes comvor-api's 404 on for a suggestion that is not in this conversation" do
      stub_press('send', status: 404, body: '{"error":"not_found"}')

      press('send')

      expect(response).to have_http_status(:not_found)
      expect(response.parsed_body).to eq('error' => 'not_found')
    end

    it 'passes a dismiss on as 204 with no body' do
      stub = stub_press('dismiss', status: 204, body: '').with(body: '{}')

      press('dismiss')

      expect(stub).to have_been_requested
      expect(response).to have_http_status(:no_content)
      expect(response.body).to be_empty
    end

    it 'passes a saved note on as 201 with no body' do
      stub_press('note', status: 201, body: '')

      press('note', { title: 'Haircut', content: 'A haircut is MVR 150.' })

      expect(response).to have_http_status(:created)
      expect(response.body).to be_empty
    end

    it 'passes the reason answer on' do
      stub_press('reason', status: 200, body: fixture('reason_note_draft'))

      press('reason', { reason: 'missing_info' })

      expect(response.body).to eq(fixture('reason_note_draft'))
    end

    # The clients wait that long before they ask again.
    it 'says how long to wait after a 429, for a read and for a press' do
      too_many = { status: 429, body: { error: 'rate_limited' }.to_json, headers: { 'Retry-After' => '60' } }
      stub_request(:get, "#{api_url}/suggestion").to_return(too_many)
      stub_request(:post, "#{api_url}/suggestions/41/send").to_return(too_many)
      show
      expect(response).to have_http_status(:too_many_requests)
      expect(response.headers['Retry-After']).to eq('60')
      press('send')
      expect(response.headers['Retry-After']).to eq('60')
    end

    ['', 'soon', '-5', '60, 120', '99999999999'].each do |value|
      it "passes no Retry-After on that is not a number of seconds: #{value.inspect}" do
        stub_request(:get, "#{api_url}/suggestion").to_return(status: 429, body: '{}', headers: { 'Retry-After' => value })
        show
        expect(response).to have_http_status(:too_many_requests)
        expect(response.headers).not_to include('Retry-After')
      end
    end

    it 'has no Retry-After on another answer' do
      stub_request(:get, "#{api_url}/suggestion").to_return(status: 200, body: fixture('none'), headers: { 'Retry-After' => '60' })
      show
      expect(response.headers).not_to include('Retry-After')
    end

    [403, 422, 429, 500].each do |status|
      it "passes a #{status} with a JSON body on" do
        stub_press('note', status: status, body: '{"error":"some_code"}')

        press('note', { title: 'a', content: 'b' })

        expect(response).to have_http_status(status)
        expect(response.parsed_body).to eq('error' => 'some_code')
      end
    end

    it 'forwards the text and the kind and picked of each action, and nothing else' do
      sent = forwarded_body('send', { text: 'Hi', user_id: administrator.id, role: 'administrator', assigned: true,
                                      reason: 'tone', title: 'x', conversation_id: 999, secret: 'forged',
                                      actions: [{ kind: 'close', picked: false, sentence: 'injected', user_id: 1 }] })

      expect(sent).to eq('text' => 'Hi', 'actions' => [{ 'kind' => 'close', 'picked' => false }])
    end

    it 'forwards an empty text and an empty list, which mean something' do
      expect(forwarded_body('send', { text: '', actions: [] })).to eq('text' => '', 'actions' => [])
    end

    it 'takes no id from the body' do
      stub = stub_press('send')

      press('send', { id: 99, conversation_id: 99, account_id: 99 })

      expect(stub).to have_been_requested.once
      expect(response).to have_http_status(:accepted)
    end

    it 'leaves out what the card left out' do
      expect(forwarded_body('send', {})).to eq({})
    end

    it 'forwards null, which means left out' do
      expect(forwarded_body('send', { text: nil, actions: nil })).to eq('text' => nil, 'actions' => nil)
    end

    it 'takes no field from the query string' do
      sent = nil
      stub_press('send').with { |request| sent = JSON.parse(request.body) }

      post "#{card_url}/suggestions/41/send?text=injected&actions[][kind]=close&actions[][picked]=true", params: {}, headers: headers, as: :json

      expect(sent).to eq({})
    end

    it 'takes an object with white space before it' do
      stub = stub_press('send').with(body: { text: 'Hi' }.to_json)

      post "#{card_url}/suggestions/41/send", params: "\n {\"text\":\"Hi\"}", headers: headers.merge('CONTENT_TYPE' => 'application/json')

      expect(stub).to have_been_requested.once
    end

    # Rails refuses this one itself, before the controller.
    it 'answers 400 and sends nothing when the body is broken JSON' do
      post "#{card_url}/suggestions/41/send", params: '{"text":', headers: headers.merge('CONTENT_TYPE' => 'application/json')

      expect(response).to have_http_status(:bad_request)
      expect_no_request
    end

    # Rails makes parameters of these too, without what the person changed.
    every_press = %w[send dismiss reason note]
    [['a list', '[{"text":"Hi"}]', 'application/json'], ['a word', '"text"', 'application/json'], ['null', 'null', 'application/json'],
     ['nothing', '', 'application/json'], ['plain text', '{"text":"Hi"}', 'text/plain'],
     ['a form', 'text=Hi', 'application/x-www-form-urlencoded']].each do |name, body, type|
      it "answers 400 and sends nothing when the body is #{name}" do
        every_press.each do |action|
          post "#{card_url}/suggestions/41/#{action}", params: body, headers: headers.merge('CONTENT_TYPE' => type)

          expect(response).to have_http_status(:bad_request)
          expect(response.parsed_body).to eq('error' => 'bad_request')
        end
        expect_no_request
      end
    end

    it 'forwards only the reason, or only the title and content, on those routes' do
      extras = { user_id: 1, role: 'administrator', text: 'x', actions: [] }

      expect(forwarded_body('reason', extras.merge(reason: 'tone', title: 't'))).to eq('reason' => 'tone')
      expect(forwarded_body('note', extras.merge(title: 't', content: 'c', reason: 'tone'))).to eq('title' => 't', 'content' => 'c')
      expect(forwarded_body('dismiss', extras.merge(reason: 'tone'))).to eq({})
    end

    # Dropping a value of the wrong shape would send the suggestion without the
    # person's edit or unticked box, so the whole press is refused instead.
    [['send', { text: { user_id: 1 } }], ['send', { text: ['a'] }], ['send', { actions: 'close' }],
     ['send', { actions: ['close'] }], ['send', { actions: [{ kind: { a: 1 }, picked: false }] }],
     ['send', { actions: [{ kind: 'close' }] }], ['send', { actions: [{ picked: false }] }], ['send', { actions: [{}] }],
     ['send', { actions: [{ kind: 'close', picked: nil }] }], ['send', { actions: [{ kind: 'close', picked: 'false' }] }],
     ['send', { actions: [{ kind: 'handover', picked: true }, { kind: 'close' }] }],
     ['reason', { reason: ['tone'] }], ['note', { title: 't', content: { a: 1 } }]].each do |action, params|
      it "answers 400 and sends nothing for #{action} with #{params}" do
        press(action, params)

        expect(response).to have_http_status(:bad_request)
        expect(response.parsed_body).to eq('error' => 'bad_request')
        expect_no_request
      end
    end

    it 'forwards very long text whole' do
      long = 'a long reply. ' * 20_000

      expect(forwarded_body('send', { text: long })).to eq('text' => long)
    end
  end

  describe 'who may ask' do
    it 'answers 401 to someone who is not signed in' do
      show(with: {})

      expect(response).to have_http_status(:unauthorized)
      expect_no_request
    end

    it 'answers 401 to a user of another account, by session or by access token' do
      outsider = create(:user, account: create(:account), role: :administrator)

      [outsider.create_new_auth_token, { api_access_token: outsider.access_token.token }].each do |theirs|
        press('send', with: theirs)

        expect(response).to have_http_status(:unauthorized)
      end
      expect_no_request
    end

    it 'answers 404 to an agent with no access to the inbox, as for a conversation that does not exist' do
      stranger = create(:user, account: account, role: :agent)

      press('send', with: stranger.create_new_auth_token)

      expect(response).to have_http_status(:not_found)
      expect(response.parsed_body).to eq('error' => 'not_found')
      expect_no_request
    end

    it "answers 404 for a conversation the account does not have, another account's included" do
      other = create(:conversation)
      other.update_columns(display_id: 4242) # rubocop:disable Rails/SkipsModelValidations

      get "/api/v1/accounts/#{account.id}/conversations/4242/suggestion", headers: administrator.create_new_auth_token

      expect(response).to have_http_status(:not_found)
      expect(response.parsed_body).to eq('error' => 'not_found')
      expect_no_request
    end

    it 'refuses an agent bot' do
      bot = create(:agent_bot, account: account)
      create(:agent_bot_inbox, inbox: inbox, agent_bot: bot, status: 'active')

      press('send', with: { api_access_token: bot.access_token.token })

      expect(response).to have_http_status(:unauthorized)
      expect_no_request
    end

    it "refuses one person's session sent with another person's access token" do
      show(with: administrator.create_new_auth_token.merge(api_access_token: agent.access_token.token))

      expect(response).to have_http_status(:unauthorized)
      expect_no_request
    end

    it 'takes no id that is not a number' do
      strange = ["#{card_url}/suggestions/41%2F..%2F42", "#{card_url}/suggestions/41%2F42", "#{card_url}/suggestions/41x",
                 "#{card_url}x/suggestions/41", "#{card_url}%2F42/suggestions/41"]
      strange.each do |url|
        post "#{url}/send", params: {}, headers: headers, as: :json

        expect(response).not_to be_successful
      end
      expect_no_request
    end
  end

  describe 'when comvor-api is not set up' do
    [{ PORTAL_FORK_SHARED_SECRET: nil }, { PORTAL_FORK_SHARED_SECRET: '' }, { COMVOR_PORTAL_API_URL: nil }].each do |unset|
      it "answers 404 and calls nothing with #{unset}" do
        with_modified_env(unset) do
          show
          expect(response).to have_http_status(:not_found)
          expect(response.parsed_body).to eq('error' => 'not_found')
          press('send')
          expect(response).to have_http_status(:not_found)
        end
        expect_no_request
      end
    end

    it 'never sends the secret over plain HTTP in production' do
      allow(Comvor::PortalIdp).to receive(:production?).and_return(true)
      with_modified_env(COMVOR_PORTAL_API_URL: 'http://portal.example.test') { show }

      expect(response).to have_http_status(:not_found)
      expect_no_request
    end
  end

  describe 'when comvor-api cannot be reached or answers nonsense' do
    [Net::OpenTimeout, Net::ReadTimeout, Net::WriteTimeout, Errno::ECONNREFUSED, SocketError, OpenSSL::SSL::SSLError,
     EOFError, Net::ProtocolError, Net::HTTPBadResponse, Net::HTTPHeaderSyntaxError, Zlib::DataError].each do |error|
      it "answers 503 unavailable on #{error}" do
        stub_request(:post, "#{api_url}/suggestions/41/send").to_raise(error)

        press('send')

        expect_unavailable
      end
    end

    [[200, '<html>gateway</html>'], [502, '<html>bad gateway</html>'], [429, "rate limit exceeded\n"],
     [200, ''], [202, ''], [409, ''], [404, ''], [500, ''], [200, '[1]'], [200, '"ready"'], [200, 'null'], [200, "{\"state\":\"\xFF\"}"],
     [302, '{}']].each do |status, body|
      it "answers 503 unavailable to a #{status} with the body #{body.inspect}" do
        stub_card(status: status, body: body, headers: { 'Location' => 'https://elsewhere.example.test/' })

        show

        expect_unavailable
        expect(a_request(:any, /elsewhere/)).not_to have_been_made
      end
    end

    # The person is signed in, or the call would not have come this far: a 401
    # from comvor-api means the two sides' secrets differ, never a sign-out.
    it "answers 503 unavailable to comvor-api's 401, and leaves the person signed in" do
      signed_in = headers
      stub_card(status: 401, body: '{"error":"unauthorized"}',
                headers: { 'WWW-Authenticate' => 'Bearer', 'Set-Cookie' => 'cw_d_session_info=; Max-Age=0' })
      %w[send dismiss reason note].each { |action| stub_press(action, status: 401, body: '{"error":"unauthorized"}') }

      calls = [-> { show(with: signed_in) }] + %w[send dismiss reason note].map { |action| -> { press(action, with: signed_in) } }
      calls.each do |call|
        call.call

        expect_unavailable
        expect(response.headers['WWW-Authenticate']).to be_nil
        expect(response.headers['Set-Cookie'].to_s).not_to include('cw_d_session_info')
      end

      get '/api/v1/profile', headers: signed_in
      expect(response).to have_http_status(:ok)
    end

    it "does not pass comvor-api's headers on" do
      stub_card(headers: { 'Set-Cookie' => 'a=b', 'X-Comvor-Portal-Secret' => secret })

      show

      expect(response.headers.to_h.values.join).not_to include(secret)
      expect(response.headers['Set-Cookie'].to_s).not_to include('a=b')
    end
  end

  it 'gives connecting, reading and writing a few seconds each, and never repeats a call' do
    stub_press('send')
    allow(Net::HTTP).to receive(:start).and_call_original

    press('send')

    limits = { open_timeout: 3, read_timeout: 5, write_timeout: 5, max_retries: 0 }
    expect(Net::HTTP).to have_received(:start).once.with(anything, anything, hash_including(limits))
  end

  # A real socket: WebMock does not run Net::HTTP's own timeouts or retries.
  describe 'a slow comvor-api' do
    let(:server) { TCPServer.new('127.0.0.1', 0) }
    let(:connections) { [] }
    let(:threads) { [] }

    before do
      stub_const('Comvor::SuggestionsProxy::OPEN_TIMEOUT', 0.3)
      stub_const('Comvor::SuggestionsProxy::READ_TIMEOUT', 0.3)
    end

    after do
      threads.each(&:kill)
      connections.each(&:close)
      server.close
    end

    def serve
      threads << Thread.new do
        loop do
          socket = server.accept
          connections << socket
          threads << Thread.new { yield socket }
        end
      end
    end

    def timed(&)
      started = Process.clock_gettime(Process::CLOCK_MONOTONIC)
      with_modified_env(COMVOR_PORTAL_API_URL: "http://127.0.0.1:#{server.addr[1]}", &)
      Process.clock_gettime(Process::CLOCK_MONOTONIC) - started
    end

    it 'gives up on a silent api after one attempt, for a read and for a send' do
      serve { |_socket| nil }

      [-> { show }, -> { press('send') }].each_with_index do |request, index|
        expect(timed(&request)).to be < 3
        expect_unavailable
        sleep 0.1
        expect(connections.size).to eq(index + 1)
      end
    end

    it 'gives up on an api that trickles its answer, after the two timeouts together' do
      serve do |socket|
        socket.write("HTTP/1.1 200 OK\r\nContent-Length: 1000\r\n\r\n")
        100.times do
          socket.write(' ')
          sleep 0.1
        end
      rescue IOError, SystemCallError
        nil
      end

      expect(timed { show }).to be < 3
      expect_unavailable
    end
  end

  describe 'what is logged' do
    let(:log) { StringIO.new }
    let(:sink) { ActiveSupport::Logger.new(log) }

    before { Rails.logger.broadcast_to(sink) }
    after { Rails.logger.stop_broadcasting_to(sink) }

    it 'has neither the secret nor any text a person or a customer wrote' do
      stub_card(body: fixture('ready_reply'))
      stub_press('send')
      stub_press('note', status: 201, body: '')
      stub_press('reason', status: 200, body: fixture('reason_no_note'))

      show
      press('reason', { reason: 'private reason' })
      press('send', { text: 'private words of the reply', actions: [{ kind: 'close', picked: false }] })
      press('note', { title: 'private title', content: 'private note body' })

      expect(log.string).to include('Comvor::ReplySuggestionsController#deliver', 'Parameters:', '[FILTERED]')
      expect(log.string).not_to include(secret, 'private words', 'private title', 'private note', 'private reason', 'Haircut', 'haircut')
    end

    it 'names only the path and the failure when the call fails' do
      stub_request(:post, "#{api_url}/suggestions/41/send").to_raise(Errno::ECONNREFUSED.new(secret))

      press('send', { text: 'private words' })

      expect(log.string).to include('Comvor suggestions', 'ECONNREFUSED')
      expect(log.string).not_to include(secret, 'private words')
      expect(response.body).not_to include(secret)
    end

    it "leaves the rest of the app's parameter filtering as it was" do
      stub_press('send')
      press('send', { text: 'x' })

      expect(Rails.application.config.filter_parameters.map(&:to_s)).not_to include('text', 'content', 'title', 'reason')
    end
  end
end
