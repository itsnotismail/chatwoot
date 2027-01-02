# frozen_string_literal: true

# Comvor: one chat per customer. In a new inbox of a messaging channel, a
# customer who writes again after the chat was closed reopens that chat, as in
# the app they write from. Upstream starts a new conversation by default.
#
# It applies however the inbox is made (dashboard, Meta sign-in, API), and only
# when it is made: existing inboxes keep their setting. Whoever sets
# lock_to_single_conversation, true or false, gets what they set.
module Custom::Inbox
  ONE_CHAT_CHANNELS = %w[
    Channel::Whatsapp Channel::Instagram Channel::FacebookPage Channel::Telegram
    Channel::Tiktok Channel::Line Channel::Sms Channel::TwilioSms
  ].freeze

  def self.prepended(base)
    base.before_create :default_to_one_chat_per_customer
  end

  # The column's default is false, so a chosen false leaves no trace in the attributes.
  def lock_to_single_conversation=(value)
    @one_chat_chosen = !value.nil?
    super
  end

  private

  def default_to_one_chat_per_customer
    return if @one_chat_chosen

    self.lock_to_single_conversation = true if ONE_CHAT_CHANNELS.include?(channel_type)
  end
end
