# frozen_string_literal: true

# Comvor: a picture, reel or file that cannot be loaded never costs the message.
#
# Upstream downloads inside the transaction that saves the message, for
# Instagram and Facebook alike, and swallows the error around it: one failed
# download rolled back the customer's text as well.
#
# Now the message and the attachment row stay, without a file. The attachment
# then carries its external link (data_url), which the dashboard already shows
# as a link, or as an unavailable picture, and which the webhooks carry.
module Custom::Messages::Messenger::MessageBuilder
  def attach_file(attachment, file_url)
    loaded = keep_message_if_it_fails(attachment) { super }
    # Upstream cannot describe an audio attachment without a file, a plain file it can.
    attachment.update!(file_type: :file) if !loaded && attachment.audio?
  end

  def fetch_story_link(attachment)
    keep_message_if_it_fails(attachment) { super }
  end

  private

  # The savepoint keeps the outer transaction usable when a statement failed.
  def keep_message_if_it_fails(attachment, &)
    ActiveRecord::Base.transaction(requires_new: true, &)
    true
  rescue StandardError => e
    # Class only: the message of an error can hold the signed link.
    Rails.logger.warn("[#{self.class.name}] Could not load attachment #{attachment.id} of message #{attachment.message_id}: #{e.class.name}")
    ChatwootExceptionTracker.new(e, account: @inbox.account).capture_exception unless e.is_a?(Down::Error)
    attachment.reload
    false
  end
end
