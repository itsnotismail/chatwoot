require 'rails_helper'

# A new customer shares a post and asks a question with it. Instagram sends two
# webhooks at almost the same time, and the first job is slow: it fetches the
# profile, then downloads the post inside its database transaction.
# Real concurrency needs rows other database connections can see, so this
# group runs without transactional fixtures and deletes what it created.
RSpec.describe Webhooks::InstagramEventsJob do
  include ActiveJob::TestHelper
  include ActiveSupport::Testing::TimeHelpers

  self.use_transactional_tests = false

  let(:sender_id) { "Sender-id-#{SecureRandom.hex(4)}" }
  let(:entry_id) { SecureRandom.uuid }
  let!(:account) { create(:account) }
  let!(:channel) { create(:channel_instagram, account: account, instagram_id: 'chatwoot-app-user-id-1') }
  let(:inbox) { channel.inbox }
  let(:lock_key) { format(Redis::Alfred::IG_MESSAGE_MUTEX, sender_id: sender_id, ig_account_id: entry_id) }

  let(:shared_post) { entries_for(:instagram_ig_post_event) }
  let(:question) { entries_for(:instagram_message_create_event) }

  # The slow request of the first job says that it was reached, then waits for the release.
  let(:reached) { Queue.new }
  let(:release) { Queue.new }
  let(:threads) { [] }

  before do
    # In the specs every pooled connection is a MockRedis with its own data. Two jobs must see the same lock.
    shared_redis = ConnectionPool.new(size: 1, timeout: 5) { Redis::Namespace.new('alfred', redis: MockRedis.new) }
    allow($alfred).to receive(:with) { |&block| shared_redis.with(&block) } # rubocop:disable Style/GlobalVars

    stub_request(:get, %r{https://graph\.instagram\.com/v22\.0/Sender-id-}).to_return { profile_response }
    stub_request(:get, /lookaside\.fbsbx\.com/).to_return(status: 200, body: 'image')
  end

  after do
    release << true
    threads.each { |thread| thread.join(10) }
    clear_enqueued_jobs
    delete_created_rows
  end

  def entries_for(factory)
    build(factory, sender_id: sender_id, ig_entry_id: entry_id).with_indifferent_access[:entry]
  end

  def profile_response
    { status: 200, body: { name: 'Jane', username: 'jane', id: sender_id }.to_json, headers: { 'Content-Type' => 'application/json' } }
  end

  def delete_created_rows
    ContactInbox.where(inbox_id: inbox.id).delete_all
    ActiveStorage::Attachment.where(record_type: 'Attachment', record_id: Attachment.where(account_id: account.id).select(:id)).destroy_all
    delete_rows_of_account
    Audited::Audit.where(associated_type: 'Account', associated_id: account.id).delete_all
    Account.where(id: account.id).delete_all
  end

  def delete_rows_of_account
    connection = ActiveRecord::Base.connection
    tables = connection.tables.select { |table| connection.column_exists?(table, :account_id) }
    tables.each { |table| connection.exec_delete("DELETE FROM #{table} WHERE account_id = #{account.id.to_i}") }
  end

  def hold
    reached << true
    release.pop(timeout: 20)
  end

  # Runs the first job in its own thread, up to its slow request.
  def start_first_job
    threads << Thread.new { Rails.application.executor.wrap { described_class.perform_now(shared_post) } }
    reached.pop(timeout: 10) || raise('the first job never reached its slow request')
  end

  def finish_first_job
    release << true
    threads.first.join(10) || raise('the first job did not finish')
  end

  def run_waiting_jobs
    perform_enqueued_jobs(only: described_class)
  end

  # Runs every retry at the time it was planned for, and returns how long the job waited in all.
  def run_retries_on_time
    started_at = Time.current
    while (retried = enqueued_jobs.find { |job| job['job_class'] == described_class.name })
      enqueued_jobs.delete(retried)
      travel_to(Time.zone.at(retried[:at]), with_usec: true)
      ActiveJob::Base.execute(retried)
    end
    Time.current - started_at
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

    start_first_job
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

    start_first_job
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
