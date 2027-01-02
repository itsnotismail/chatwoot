# Two webhook jobs of one new customer that overlap. Real concurrency needs rows
# other database connections can see, so these groups run without transactional
# fixtures and delete what they created.
# The including spec defines account, inbox and lock_key.
RSpec.shared_context 'with overlapping webhook jobs' do
  include ActiveJob::TestHelper
  include ActiveSupport::Testing::TimeHelpers

  self.use_transactional_tests = false

  # The slow request of the first job says that it was reached, then waits for the release.
  let(:reached) { Queue.new }
  let(:release) { Queue.new }
  let(:threads) { [] }

  before do
    # In the specs every pooled connection is a MockRedis with its own data. Two jobs must see the same lock.
    shared_redis = ConnectionPool.new(size: 1, timeout: 5) { Redis::Namespace.new('alfred', redis: MockRedis.new) }
    allow($alfred).to receive(:with) { |&block| shared_redis.with(&block) } # rubocop:disable Style/GlobalVars
  end

  after do
    release << true
    threads.each { |thread| thread.join(10) }
    clear_enqueued_jobs
    delete_created_rows
  end

  def delete_created_rows
    ContactInbox.where(inbox_id: inbox.id).delete_all
    ActiveStorage::Attachment.where(record_type: 'Attachment', record_id: Attachment.where(account_id: account.id).select(:id)).find_each(&:purge)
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
  def start_first_job(*)
    threads << Thread.new { Rails.application.executor.wrap { described_class.perform_now(*) } }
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
end
