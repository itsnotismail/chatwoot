# frozen_string_literal: true

# Refuses events that Meta did not sign, once that is switched on
# (Comvor::MetaSignature).
module Custom::Webhooks::InstagramController
  def events
    return head(:unauthorized) if Comvor::MetaSignature.refuse?(request, %i[instagram_login instagram_page]) { signed_channels }

    super
  end

  private

  # The channels the job will write to, found the way the job finds them. One
  # request can carry events for several.
  def signed_channels
    job = ::Webhooks::InstagramEventsJob.new
    params.to_unsafe_hash[:entry].flat_map do |entry|
      # Upstream puts Meta's test event into the newest Instagram login channel.
      next [[:instagram_login, nil]] if job.send(:test_event?, entry)

      job.send(:messages, entry).filter_map do |messaging|
        channel = job.send(:find_channel, job.send(:instagram_id, messaging))
        [channel.is_a?(Channel::Instagram) ? :instagram_login : :instagram_page, channel.id] if channel
      end
    end
  end
end
