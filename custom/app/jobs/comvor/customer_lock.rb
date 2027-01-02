# frozen_string_literal: true

# Comvor: one customer, one job at a time, however slow the first job is.
# Prepended to the Instagram and Facebook webhook jobs.
#
# Upstream holds the lock per customer for one second. The first job fetches
# the profile and downloads the shared picture or video inside its database
# transaction, which often takes longer. The lock then ran out before the
# commit: the next job could not see the new conversation and opened a second
# one, or hung on the uncommitted contact until the database gave up.
#
# - The lock outlives a slow job. It is released as soon as the job ends, so
#   LOCK_TTL only matters after a worker died with the lock in its hands.
# - A waiting job tries for longer than LOCK_TTL. It tries often at first, so
#   that messages stay in order, and then less often.
# - A job that never got the lock runs without it (as upstream does for
#   Instagram since chatwoot/chatwoot#14647): a message must not be lost.
module Comvor::CustomerLock
  LOCK_TTL = 60.seconds
  QUICK_RETRIES = 10
  # 10 waits of 1 second and 11 of 5 seconds: 65 seconds, longer than LOCK_TTL.
  LOCK_ATTEMPTS = 22
  LOCK_WAIT = ->(executions) { executions <= QUICK_RETRIES ? 1.second : 5.seconds }

  def self.prepended(base)
    # The handler declared last wins, so this one replaces upstream's.
    base.retry_on(MutexApplicationJob::LockAcquisitionError, wait: LOCK_WAIT, attempts: LOCK_ATTEMPTS) do |job, _error|
      job.perform_unlocked
    end
  end

  # Ignores the timeout the caller asks for: upstream's is too short.
  def with_lock(lock_key, _timeout = nil, &)
    return yield if @unlocked

    super(lock_key, LOCK_TTL, &)
  end

  def perform_unlocked
    Rails.logger.warn("[#{self.class.name}] Processing without the lock after #{executions} attempts")
    @unlocked = true
    perform(*arguments)
  end
end
