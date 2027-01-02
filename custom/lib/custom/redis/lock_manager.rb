# frozen_string_literal: true

# Comvor: only the holder of a lock can release it.
#
# Upstream's unlock deletes the key, whoever holds it. A job that outlives its
# lock then removes the lock of the next job, and a third one gets in.
# Here each lock carries a token of its own, and unlock deletes the key only
# while it still holds that token.
module Custom::Redis::LockManager
  def lock(key, timeout = ::Redis::LockManager::LOCK_TIMEOUT)
    token = SecureRandom.uuid
    return false unless ::Redis::Alfred.set(key, token, nx: true, ex: timeout)

    held_tokens[key] = token
    true
  end

  def unlock(key)
    token = held_tokens.delete(key)
    delete_if_held(key, token) if token
    true
  end

  private

  def held_tokens
    @held_tokens ||= {}
  end

  # WATCH makes the delete fail if the key changes after it was read.
  def delete_if_held(key, token)
    $alfred.with do |conn| # rubocop:disable Style/GlobalVars
      conn.watch(key) do
        if conn.get(key) == token
          conn.multi { |transaction| transaction.del(key) }
        else
          conn.unwatch
        end
      end
    end
  end
end
