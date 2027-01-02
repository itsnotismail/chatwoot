require 'rails_helper'

# One chat per customer, from the outside: how inboxes are made, what a message
# after a closed chat does, and where a team member's new chat lands.
RSpec.describe 'Comvor: one chat per customer', type: :request do
  let(:account) { create(:account) }
  let(:admin) { create(:user, account: account, role: :administrator) }
  let(:headers) { admin.create_new_auth_token }

  before { stub_request(:any, /graph\.facebook\.com|graph\.instagram\.com|waba\.360dialog\.io/).to_return(status: 200, body: '{}') }

  describe 'a new inbox made through the inbox API' do
    let(:line) { { type: 'line', line_channel_id: 'line-1', line_channel_secret: 'secret', line_channel_token: 'token' } }

    def create_inbox(**settings)
      post "/api/v1/accounts/#{account.id}/inboxes", headers: headers, params: { name: 'LINE', channel: line, **settings }, as: :json
      expect(response).to have_http_status(:success)
      response.parsed_body
    end

    it 'starts with one chat per customer' do
      expect(create_inbox).to include('lock_to_single_conversation' => true)
    end

    it 'keeps false when the request says so, and can be switched later' do
      inbox = create_inbox(lock_to_single_conversation: false)
      expect(inbox).to include('lock_to_single_conversation' => false)

      patch "/api/v1/accounts/#{account.id}/inboxes/#{inbox['id']}", headers: headers, params: { lock_to_single_conversation: true }, as: :json
      expect(response.parsed_body).to include('lock_to_single_conversation' => true)

      patch "/api/v1/accounts/#{account.id}/inboxes/#{inbox['id']}", headers: headers, params: { lock_to_single_conversation: false }, as: :json
      expect(response.parsed_body).to include('lock_to_single_conversation' => false)
    end
  end

  it 'starts with one chat per customer after the WhatsApp sign-up at Meta' do
    allow(Channel::Whatsapp).to receive(:new).and_wrap_original do |original, *args|
      original.call(*args).tap { |channel| allow(channel).to receive_messages(validate_provider_config: nil, sync_templates: nil) }
    end
    allow(Whatsapp::WebhookSetupService).to receive(:new).and_return(instance_double(Whatsapp::WebhookSetupService, perform: nil))

    channel = Whatsapp::ChannelCreationService.new(
      account, { waba_id: 'waba-1',
                 business_name: 'Shop' }, { phone_number_id: 'phone-1', phone_number: '+12025550101', business_name: 'Shop' }, 'token'
    ).perform

    expect(channel.inbox.reload.lock_to_single_conversation).to be(true)
  end

  shared_examples 'one chat per customer' do
    let(:conversation) { inbox.conversations.first }

    before do
      receive_message('First question')
      conversation.resolved!
    end

    it 'opens the closed chat again when the customer writes back' do
      receive_message('One more thing')

      expect(inbox.conversations.count).to eq(1)
      expect(conversation.reload).to be_open
      expect(conversation.messages.incoming.order(:id).pluck(:content)).to eq(['First question', 'One more thing'])
    end

    it 'gives the closed chat back to the AI bot when one is attached' do
      create(:agent_bot_inbox, inbox: inbox, status: 'active')
      receive_message('One more thing')

      expect(inbox.conversations.count).to eq(1)
      expect(conversation.reload).to be_pending
    end

    it 'puts a chat started by the team into the same one' do
      post "/api/v1/accounts/#{account.id}/conversations",
           headers: headers, params: { source_id: customer_id, inbox_id: inbox.id, message: { content: 'Hello again' } }, as: :json

      expect(response).to have_http_status(:success)
      expect(response.parsed_body['id']).to eq(conversation.display_id)
      expect(inbox.conversations.count).to eq(1)
    end
  end

  context 'with Instagram' do
    let(:customer_id) { 'customer-1' }
    let(:inbox) { create(:channel_instagram, account: account, instagram_id: 'shop-1').inbox }

    before { create(:contact_inbox, inbox: inbox, contact: create(:contact, account: account), source_id: customer_id) }

    def receive_message(text)
      messaging = { sender: { id: customer_id }, recipient: { id: 'shop-1' }, message: { mid: SecureRandom.uuid, text: text } }
      Webhooks::InstagramEventsJob.perform_now([{ id: 'shop-1', messaging: [messaging] }.with_indifferent_access])
    end

    it_behaves_like 'one chat per customer'
  end

  context 'with WhatsApp' do
    let(:customer_id) { '12025550199' }
    let(:inbox) { create(:channel_whatsapp, account: account, sync_templates: false).inbox }

    def receive_message(text)
      message = { from: customer_id, id: SecureRandom.uuid, text: { body: text }, timestamp: Time.current.to_i.to_s, type: 'text' }
      params = { contacts: [{ profile: { name: 'Jane' }, wa_id: customer_id }], messages: [message] }
      Whatsapp::IncomingMessageService.new(inbox: inbox, params: params.with_indifferent_access).perform
    end

    it_behaves_like 'one chat per customer'
  end
end
