# frozen_string_literal: true

# Refuses events that Meta did not sign, once that is switched on
# (Comvor::MetaSignature).
module Custom::Webhooks::InstagramController
  def events
    refused = Comvor::MetaSignature.guard(request, %i[instagram_login instagram_page], method(:signed_channels)) { super }
    head(:unauthorized) if refused
  end

  private

  # The channels the job will write to. One request can carry events for
  # several, up to 1,000 by Meta's documentation and any number from others.
  def signed_channels
    job = ::Webhooks::InstagramEventsJob.new
    tests, entries = params.to_unsafe_hash[:entry].partition { |entry| job.send(:test_event?, entry) }
    ids = entries.flat_map { |entry| job.send(:messages, entry).map { |messaging| job.send(:instagram_id, messaging) } }

    # Upstream puts Meta's test event into the newest Instagram login channel.
    (tests.any? ? [[:instagram_login, nil]] : []) + channels_of(ids.uniq)
  end

  # The rule of the job's find_channel (a direct login wins over a page), in
  # two queries for all ids instead of two for each.
  def channels_of(ids)
    raise ArgumentError, 'not an id' unless ids.all? { |id| id.is_a?(String) || id.is_a?(Integer) }

    ids = ids.map(&:to_s)
    logins = Channel::Instagram.where(instagram_id: ids).pluck(:instagram_id, :id).to_h
    pages = Channel::FacebookPage.where(instagram_id: ids - logins.keys).ids
    logins.values.map { |id| [:instagram_login, id] } + pages.map { |id| [:instagram_page, id] }
  end
end
