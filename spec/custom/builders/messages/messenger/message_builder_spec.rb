require 'rails_helper'

# What a customer wrote must be saved even when the picture, reel or file sent
# with it cannot be loaded. The attachment stays, with its external link only.
RSpec.describe Messages::Messenger::MessageBuilder do
  let(:account) { create(:account) }
  let(:media_url) { 'https://cdn.example.com/media/picture.jpg?signature=secret' }
  let(:message) { inbox.messages.incoming.first }
  let(:attachment) { message.attachments.first }
  let(:created_events) { [] }

  before do
    allow(Rails.configuration.dispatcher).to receive(:dispatch).and_call_original
    allow(Rails.configuration.dispatcher).to receive(:dispatch).with('message.created', any_args) { |*, **data| created_events << data[:message] }
  end

  shared_examples 'a message that outlives its attachment' do
    {
      'times out' => ->(request) { request.to_timeout },
      'is refused (403)' => ->(request) { request.to_return(status: 403) },
      'is gone (404)' => ->(request) { request.to_return(status: 404) },
      'fails on the server (500)' => ->(request) { request.to_return(status: 500) },
      'breaks off' => ->(request) { request.to_raise(Errno::ECONNRESET) }
    }.each do |failure, respond|
      it "saves the text and the external link when the download #{failure}" do
        respond.call(stub_request(:get, media_url))

        receive_message(text: 'Do you have this?', type: 'image')

        expect(message.content).to eq('Do you have this?')
        expect(message.attachments.count).to eq(1)
        expect(attachment).to have_attributes(file_type: 'image', external_url: media_url)
        expect(attachment.file).not_to be_attached
        expect(created_events).to eq([message])
      end
    end

    it 'saves the message when the link is broken' do
      receive_message(text: 'Do you have this?', type: 'image', url: 'not a link')

      expect(message.content).to eq('Do you have this?')
      expect(attachment.external_url).to eq('not a link')
    end

    it 'saves the message when the file loads but cannot be stored' do
      stub_request(:get, media_url).to_return(status: 200, body: 'image')
      # A failed statement spoils the whole database transaction, unless it has a savepoint of its own.
      allow_any_instance_of(ActiveStorage::Attached::One).to receive(:attach) { ActiveRecord::Base.connection.execute('SELECT 1 / 0') } # rubocop:disable RSpec/AnyInstance

      receive_message(text: 'Do you have this?', type: 'image')

      expect(message.content).to eq('Do you have this?')
      expect(attachment.file).not_to be_attached
    end

    %w[image video audio file share].each do |type|
      it "gives the webhooks a #{type} with its external link" do
        stub_request(:get, media_url).to_return(status: 404)

        receive_message(type: type)

        data = message.webhook_data[:attachments]
        expect(data.pluck(:data_url)).to eq([media_url])
        expect(message.push_event_data[:attachments].pluck(:data_url)).to eq([media_url])
      end
    end

    it 'does not write the signed link into the log' do
      stub_request(:get, media_url).to_return(status: 404)
      allow(Rails.logger).to receive(:warn)

      receive_message(type: 'image')

      expect(Rails.logger).to have_received(:warn).with(/could not load .*Down::NotFound/i)
      expect(Rails.logger).not_to have_received(:warn).with(/signature/)
    end
  end

  context 'with Instagram' do
    let(:channel) { create(:channel_instagram, account: account, instagram_id: 'chatwoot-app-user-id-1') }
    let(:inbox) { channel.inbox }

    before { create(:contact_inbox, inbox: inbox, contact: create(:contact, account: account), source_id: 'customer-1') }

    def receive_message(type:, text: nil, url: media_url)
      messaging = { sender: { id: 'customer-1' }, recipient: { id: channel.instagram_id },
                    message: { mid: 'mid-1', text: text, attachments: [{ type: type, payload: { url: url } }] } }.with_indifferent_access
      Messages::Instagram::MessageBuilder.new(messaging, inbox).perform
    end

    it_behaves_like 'a message that outlives its attachment'

    it 'saves a story mention when neither the picture nor the story can be loaded' do
      stub_request(:get, media_url).to_timeout
      stub_request(:get, %r{https://graph\.instagram\.com/.*/mid-1}).to_timeout

      receive_message(type: 'story_mention')

      expect(message.attachments.pluck(:external_url)).to eq([media_url])
      expect(created_events).to eq([message])
    end
  end

  context 'with Facebook Messenger' do
    let(:channel) { create(:channel_facebook_page, account: account, inbox: create(:inbox, account: account)) }
    let(:inbox) { channel.inbox }

    before do
      stub_request(:post, /graph\.facebook\.com/)
      allow(Koala::Facebook::API).to receive(:new)
        .and_return(instance_double(Koala::Facebook::API, get_object: { 'first_name' => 'Jane', 'last_name' => 'Doe' }))
    end

    def receive_message(type:, text: nil, url: media_url)
      event = { messaging: { sender: { id: 'customer-1' }, recipient: { id: channel.page_id },
                             message: { mid: 'mid-1', text: text, attachments: [{ type: type, payload: { url: url } }] } } }
      Messages::Facebook::MessageBuilder.new(Integrations::Facebook::MessageParser.new(event.to_json), inbox).perform
    end

    it_behaves_like 'a message that outlives its attachment'
  end
end
