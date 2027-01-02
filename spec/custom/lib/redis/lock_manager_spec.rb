require 'rails_helper'

RSpec.describe Redis::LockManager do
  let(:lock_key) { 'comvor_test_lock' }
  let(:old_holder) { described_class.new }
  let(:new_holder) { described_class.new }

  after { Redis::Alfred.delete(lock_key) }

  it 'does not remove the lock of a newer holder after its own ran out' do
    old_holder.lock(lock_key)
    Redis::Alfred.delete(lock_key) # the lock ran out
    new_holder.lock(lock_key)

    old_holder.unlock(lock_key)
    expect(new_holder.locked?(lock_key)).to be(true)

    new_holder.unlock(lock_key)
    expect(new_holder.locked?(lock_key)).to be(false)
  end

  it 'does not remove a lock it never got' do
    old_holder.lock(lock_key)
    expect(new_holder.lock(lock_key)).to be(false)

    new_holder.unlock(lock_key)
    expect(old_holder.locked?(lock_key)).to be(true)
  end

  it 'can take and release the same lock again' do
    2.times do
      expect(old_holder.lock(lock_key)).to be(true)
      old_holder.unlock(lock_key)
    end
    expect(old_holder.locked?(lock_key)).to be(false)
  end
end
