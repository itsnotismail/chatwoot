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

  # Yields to take the event in, unless it is refused; returns whether it was.
  # `channels` returns the channels the event is for, as [kind, channel id].
  #
  # They are looked up first only when that decides: a kind is on and no app of
  # ours signed. In every other case the event is in and Meta has its answer
  # before the lookup, so nothing that goes wrong there can lose it.
  def guard(request, kinds, channels)
    positions = kinds.map { |kind| position(kind) }
    undecided = positions.include?('on') && signer(request, kinds).nil?
    return true if undecided && refuse?(request, kinds, channels)

    yield
    after_reply(request) { log(request, kinds, channels) } unless undecided || positions.all?('off')
    false
  end

  # An error here goes back to Meta as a 500, and Meta sends the event again.
  def refuse?(request, kinds, channels)
    readable_channels(kinds, channels).map { |kind, channel_id| refused?(request, kind, channel_id) }.any?
  end

  def log(request, kinds, channels)
    Rails.application.executor.wrap { refuse?(request, kinds, channels) }
  rescue StandardError => e
    Rails.logger.error("[META_SIGNATURE] let through, but not checked: #{e.class}")
  end

  # Puma runs these once the answer is sent. Other servers may not know them.
  def after_reply(request, &check)
    request.raw_post # keeps the bytes; the server lets go of them
    callbacks = request.get_header('rack.after_reply')
    callbacks ? callbacks << check : yield
  end

  def position(kind)
    value = ENV.fetch(KINDS.fetch(kind).setting, '').strip.downcase
    return value if POSITIONS.include?(value)

    Rails.logger.warn("[META_SIGNATURE] #{KINDS.fetch(kind).setting} is not one of #{POSITIONS.join(', ')}: off") if value.present?
    'off'
  end

  # A body that cannot be read must not slip past the check, so it counts for
  # every kind. A database that fails says nothing about the body.
  def readable_channels(kinds, channels)
    channels.call.uniq
  rescue ActiveRecord::ActiveRecordError
    raise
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
    signer = signed_by(request, [kind.secret, kind.also_ours])
    return ['ok', signer] if signer
    return ['no_secret', nil] if kind.secret.nil? || secret(kind.secret).blank?

    [request.headers[HEADER].blank? ? 'missing' : 'wrong', nil]
  end

  # The app of ours that signed, whichever of these kinds the event is for.
  # Kinds that share an address accept the same secrets.
  def signer(request, kinds)
    signed_by(request, KINDS.fetch_values(*kinds).flat_map { |kind| [kind.secret, kind.also_ours] }.uniq)
  end

  def signed_by(request, names)
    given = request.headers[HEADER].to_s
    names.compact.find { |name| signed_with?(name, request.raw_post, given) }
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
