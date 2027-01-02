require 'rails_helper'

# One chat per customer: what a new inbox starts with.
RSpec.describe Inbox do
  let(:account) { create(:account) }

  def new_inbox(channel, **settings)
    channel.account = account
    channel.save!(validate: false)
    described_class.create!(account: account, name: 'New inbox', channel: channel, **settings).reload
  end

  def line_channel
    Channel::Line.new(line_channel_id: 'line-1', line_channel_secret: 'secret', line_channel_token: 'token')
  end

  before do
    stub_request(:any, /graph\.facebook\.com|graph\.instagram\.com|waba\.360dialog\.io|api\.telegram\.org/)
      .to_return(status: 200, body: { ok: true, result: {} }.to_json, headers: { 'Content-Type' => 'application/json' })
  end

  {
    'WhatsApp' => -> { Channel::Whatsapp.new(phone_number: '+12025550101', provider_config: { 'api_key' => 'key' }) },
    'Instagram' => -> { Channel::Instagram.new(access_token: 'token', instagram_id: 'ig-1', expires_at: 60.days.from_now) },
    'Facebook' => -> { Channel::FacebookPage.new(page_access_token: 'token', user_access_token: 'token', page_id: 'page-1') },
    'Telegram' => -> { Channel::Telegram.new(bot_token: 'token') },
    'TikTok' => lambda {
      Channel::Tiktok.new(business_id: 'tt-1', access_token: 'token', refresh_token: 'token',
                          expires_at: 1.day.from_now, refresh_token_expires_at: 30.days.from_now)
    },
    'LINE' => -> { line_channel },
    'SMS' => -> { Channel::Sms.new(phone_number: '+12025550102', provider_config: { 'api_key' => 'key' }) },
    'Twilio' => -> { Channel::TwilioSms.new(phone_number: '+12025550103', account_sid: 'sid', auth_token: 'token', medium: :whatsapp) }
  }.each do |name, channel|
    it "starts with one chat per customer for #{name}" do
      expect(new_inbox(instance_exec(&channel)).lock_to_single_conversation).to be(true)
    end
  end

  {
    'a website' => -> { Channel::WebWidget.new(website_url: 'https://example.com') },
    'email' => -> { Channel::Email.new(email: 'care@example.com', forward_to_email: 'in@example.com') },
    'the API' => -> { Channel::Api.new }
  }.each do |name, channel|
    it "leaves the setting off for #{name}" do
      expect(new_inbox(instance_exec(&channel)).lock_to_single_conversation).to be(false)
    end
  end

  it 'keeps false when it is set at creation' do
    expect(new_inbox(line_channel, lock_to_single_conversation: false).lock_to_single_conversation).to be(false)
  end

  it 'keeps false when it is set later, through every other change' do
    inbox = new_inbox(line_channel)
    inbox.update!(lock_to_single_conversation: false)
    described_class.find(inbox.id).update!(name: 'Another name')

    expect(inbox.reload.lock_to_single_conversation).to be(false)
  end

  it 'does not touch an existing inbox that has it off' do
    inbox = new_inbox(line_channel)
    described_class.where(id: inbox.id).update_all(lock_to_single_conversation: false) # rubocop:disable Rails/SkipsModelValidations
    described_class.find(inbox.id).update!(name: 'Another name')

    expect(inbox.reload.lock_to_single_conversation).to be(false)
  end
end
