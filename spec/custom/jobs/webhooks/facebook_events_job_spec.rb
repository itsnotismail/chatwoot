require 'rails_helper'
require_relative '../../support/comvor_overlapping_jobs'

# The Facebook side of instagram_events_job_spec.rb: the same lock, the same slow download.
RSpec.describe Webhooks::FacebookEventsJob do
  include_context 'with overlapping webhook jobs'

  let!(:account) { create(:account) }
  let!(:channel) do
    stub_request(:post, /graph\.facebook\.com/)
    create(:channel_facebook_page, account: account, inbox: create(:inbox, account: account), page_id: "page-#{SecureRandom.hex(4)}")
  end
  let(:inbox) { channel.inbox }
  let(:sender_id) { "sender-#{SecureRandom.hex(4)}" }
  let(:lock_key) { format(Redis::Alfred::FACEBOOK_MESSAGE_MUTEX, sender_id: sender_id, recipient_id: channel.page_id) }

  let(:picture) { event(mid: 'picture', attachments: [{ type: 'image', payload: { url: 'https://cdn.example.com/picture.jpg' } }]) }
  let(:question) { event(mid: 'question', text: 'How much is this?') }

  before do
    allow(Koala::Facebook::API).to receive(:new)
      .and_return(instance_double(Koala::Facebook::API, get_object: { 'first_name' => 'Jane', 'last_name' => 'Doe' }))
  end

  def event(message)
    { messaging: { sender: { id: sender_id }, recipient: { id: channel.page_id }, message: message } }.to_json
  end

  it 'keeps the question in the conversation of the picture when the download takes longer than a second' do
    stub_request(:get, 'https://cdn.example.com/picture.jpg').to_return do
      hold
      { status: 200, body: 'image' }
    end

    start_first_job(picture)
    sleep 1.5
    described_class.perform_now(question)
    finish_first_job
    run_waiting_jobs

    expect(inbox.conversations.count).to eq(1)
    expect(inbox.conversations.first.messages.incoming.order(:id).pluck(:source_id)).to eq(%w[picture question])
  end

  it 'processes the message without the lock when the lock never comes free, and leaves that lock alone' do
    Redis::LockManager.new.lock(lock_key, 1.hour)
    described_class.perform_now(question)

    waited = run_retries_on_time

    expect(waited).to be > 60
    expect(inbox.messages.pluck(:source_id)).to eq(['question'])
    expect(Redis::Alfred.exists?(lock_key)).to be(true)
  end
end
