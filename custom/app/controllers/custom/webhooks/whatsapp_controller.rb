# frozen_string_literal: true

# Refuses events that Meta did not sign, once that is switched on
# (Comvor::MetaSignature).
module Custom::Webhooks::WhatsappController
  def process_payload
    return head(:unauthorized) if Comvor::MetaSignature.refuse?(request, %i[whatsapp_embedded whatsapp_manual]) { signed_channels }

    super
  end

  private

  # The channel the job will write to, found by the job itself: the number in
  # the body can win over the one in the address.
  def signed_channels
    channel = ::Webhooks::WhatsappEventsJob.new.send(:find_channel_from_whatsapp_business_payload, params.to_unsafe_hash)
    return [] if channel.nil?

    embedded = channel.provider == 'whatsapp_cloud' && channel.provider_config['source'] == 'embedded_signup'
    [[embedded ? :whatsapp_embedded : :whatsapp_manual, channel.id]]
  end
end
