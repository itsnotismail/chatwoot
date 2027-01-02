require 'rails_helper'
require_relative '../../support/comvor_overlapping_jobs'

# A new customer shares a post and asks a question with it. Instagram sends two
# webhooks at almost the same time, and the first job is slow: it fetches the
# profile, then downloads the post inside its database transaction.
RSpec.describe Webhooks::InstagramEventsJob do
  include_context 'with overlapping webhook jobs'

  let(:sender_id) { "Sender-id-#{SecureRandom.hex(4)}" }
  let(:entry_id) { SecureRandom.uuid }
  let!(:account) { create(:account) }
  let!(:channel) { create(:channel_instagram, account: account, instagram_id: 'chatwoot-app-user-id-1') }
  let(:inbox) { channel.inbox }
  let(:lock_key) { format(Redis::Alfred::IG_MESSAGE_MUTEX, sender_id: sender_id, ig_account_id: entry_id) }

  let(:shared_post) { entries_for(:instagram_ig_post_event) }
  let(:question) { entries_for(:instagram_message_create_event) }

  before do
    stub_request(:get, %r{https://graph\.instagram\.com/v22\.0/Sender-id-}).to_return { profile_response }
    stub_request(:get, /lookaside\.fbsbx\.com/).to_return(status: 200, body: 'image')
  end

  def entries_for(factory)
    build(factory, sender_id: sender_id, ig_entry_id: entry_id).with_indifferent_access[:entry]
  end

  def profile_response
    { status: 200, body: { name: 'Jane', username: 'jane', id: sender_id }.to_json, headers: { 'Content-Type' => 'application/json' } }
  end

  def expect_one_conversation_with_both_messages
    expect(inbox.conversations.count).to eq(1)
    expect(inbox.conversations.first.messages.incoming.order(:id).pluck(:source_id))
      .to eq([shared_post, question].map { |entries| entries.dig(0, :messaging, 0, :message, :mid) })
  end

  it 'keeps the question in the conversation of the post when the download takes longer than a second' do
    stub_request(:get, /lookaside\.fbsbx\.com/).to_return do
      hold
      { status: 200, body: 'image' }
    end

    start_first_job(shared_post)
    sleep 1.5
    described_class.perform_now(question)
    finish_first_job
    run_waiting_jobs

    expect_one_conversation_with_both_messages
  end

  it 'keeps them together when the profile takes longer than a second' do
    calls = 0
    stub_request(:get, %r{https://graph\.instagram\.com/v22\.0/Sender-id-}).to_return do
      hold if (calls += 1) == 1
      profile_response
    end

    start_first_job(shared_post)
    sleep 1.5
    described_class.perform_now(question)
    finish_first_job
    run_waiting_jobs

    expect_one_conversation_with_both_messages
  end

  it 'waits for the lock of a dead worker to run out, and loses no message' do
    Redis::LockManager.new.lock(lock_key, described_class::LOCK_TTL)
    described_class.perform_now(question)
    expect(inbox.messages.count).to eq(0)

    waited = run_retries_on_time

    expect(waited).to be_between(59, 65)
    expect(inbox.messages.pluck(:source_id)).to eq(['message-id-1'])
    expect(Redis::Alfred.exists?(lock_key)).to be(false)
  end

  it 'processes the message without the lock when the lock never comes free, and leaves that lock alone' do
    Redis::LockManager.new.lock(lock_key, 1.hour)
    described_class.perform_now(question)

    waited = run_retries_on_time

    expect(waited).to be > described_class::LOCK_TTL
    expect(inbox.messages.pluck(:source_id)).to eq(['message-id-1'])
    expect(Redis::Alfred.exists?(lock_key)).to be(true)
  end
end
