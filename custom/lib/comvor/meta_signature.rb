# frozen_string_literal: true

# Checks that an Instagram or WhatsApp webhook was signed by Meta: the header
# X-Hub-Signature-256 is the HMAC-SHA256 of the raw body, with the secret of
# the Meta app that is subscribed. (Facebook Messenger comes in through the
# facebook-messenger gem, which checks its own signature.)
#
# Each kind of channel has its own position, off by default. See
# custom/docs/meta-webhook-signature.md for how to switch it on safely.
module Comvor::MetaSignature
  HEADER = 'X-Hub-Signature-256'
  POSITIONS = %w[off report on].freeze

  Kind = Struct.new(:setting, :secret, :also_ours)

  # `secret` is the one this kind of channel is signed with. A good signature
  # by another app of ours (`also_ours`) is Meta's too, so it is accepted.
  # Without `secret` nothing can be refused: the event is let through.
  KINDS = {
    # An Instagram login app has two secrets, and Meta's documentation does
    # not say which of them signs.
    instagram_login: Kind.new('COMVOR_META_SIGNATURE_INSTAGRAM_LOGIN', 'INSTAGRAM_APP_SECRET', 'FB_APP_SECRET'),
    instagram_page: Kind.new('COMVOR_META_SIGNATURE_INSTAGRAM_PAGE', 'FB_APP_SECRET', 'INSTAGRAM_APP_SECRET'),
    whatsapp_embedded: Kind.new('COMVOR_META_SIGNATURE_WHATSAPP_EMBEDDED', 'WHATSAPP_APP_SECRET', nil),
    # A typed key belongs to the merchant's own Meta app (or to 360dialog),
    # whose secret we do not have.
    whatsapp_manual: Kind.new('COMVOR_META_SIGNATURE_WHATSAPP_MANUAL', nil, 'WHATSAPP_APP_SECRET')
  }.freeze

  module_function

  # The block returns the channels the event is for, as [kind, channel id].
  def refuse?(request, kinds, &)
    return false if kinds.all? { |kind| position(kind) == 'off' }

    channels(kinds, &).map { |kind, channel_id| refused?(request, kind, channel_id) }.any?
  rescue StandardError => e
    # On: an error goes back to Meta, which sends the event again.
    raise if kinds.any? { |kind| position(kind) == 'on' }

    Rails.logger.error("[META_SIGNATURE] not checked, let through: #{e.class}")
    false
  end

  def position(kind)
    value = ENV.fetch(KINDS.fetch(kind).setting, '').strip.downcase
    return value if POSITIONS.include?(value)

    Rails.logger.warn("[META_SIGNATURE] #{KINDS.fetch(kind).setting} is not one of #{POSITIONS.join(', ')}: off") if value.present?
    'off'
  end

  # A body that cannot be read must not slip past the check, so it counts for
  # every kind.
  def channels(kinds)
    yield.uniq
  rescue StandardError => e
    Rails.logger.warn("[META_SIGNATURE] the event could not be read: #{e.class}")
    kinds.map { |kind| [kind, nil] }
  end

  def refused?(request, kind, channel_id)
    position = position(kind)
    return false if position == 'off'

    result, signer = check(request, KINDS.fetch(kind))
    outcome = outcome(position, result)
    line = "[META_SIGNATURE] kind=#{kind} channel=#{channel_id} position=#{position} result=#{result} " \
           "signer=#{signer} outcome=#{outcome} ip=#{request.remote_ip}"
    result == 'ok' ? Rails.logger.info(line) : Rails.logger.warn(line)
    outcome == 'refused'
  end

  def outcome(position, result)
    return 'let_through' unless result.in?(%w[missing wrong])

    position == 'on' ? 'refused' : 'would_refuse'
  end

  # ok, missing (no header), wrong, or no_secret (we cannot tell).
  def check(request, kind)
    given = request.headers[HEADER].to_s
    signer = [kind.secret, kind.also_ours].compact.find { |name| signed_with?(name, request.raw_post, given) }
    return ['ok', signer] if signer
    return ['no_secret', nil] if kind.secret.nil? || secret(kind.secret).blank?

    [given.blank? ? 'missing' : 'wrong', nil]
  end

  def signed_with?(name, body, given)
    key = secret(name)
    return false if key.blank?

    ActiveSupport::SecurityUtils.secure_compare("sha256=#{OpenSSL::HMAC.hexdigest('SHA256', key, body)}", given)
  end

  def secret(name)
    GlobalConfigService.load(name, nil).to_s
  end
end
