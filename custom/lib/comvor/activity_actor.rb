# frozen_string_literal: true

# Who an activity line names when the agent bot changes a conversation.
#
# The bot's access token makes every change the Comvor api asks for, so
# Chatwoot names the bot ("Comvor AI") in the activity lines: "Conversation
# was reopened by Comvor AI", "Assigned to Aisha by Comvor AI". On a plan
# with no AI that is untrue: the api is only routing the chat to the team, no
# AI took part. The api says so by sending comvor_actor=system with the
# change, and for that request the lines name "Comvor" instead.
#
# Only an agent bot can ask (Custom::Api::V1::Accounts::ConversationsController),
# only for itself, and only to be named the fixed system name, so a person can
# never hide their own name behind it. Every other change reads as before.
module Comvor::ActivityActor
  STATE_KEY = :comvor_activity_actor_system
  PARAM = 'comvor_actor'
  SYSTEM = 'system'

  module_function

  def as_system
    previous = ActiveSupport::IsolatedExecutionState[STATE_KEY]
    ActiveSupport::IsolatedExecutionState[STATE_KEY] = true
    yield
  ensure
    ActiveSupport::IsolatedExecutionState[STATE_KEY] = previous
  end

  def system?
    ActiveSupport::IsolatedExecutionState[STATE_KEY] == true && Current.user.is_a?(AgentBot)
  end

  # The name an activity line uses: the system name while the bot acts as the
  # system, otherwise the name Chatwoot chose (nil stays nil, so upstream's
  # own fallbacks still apply).
  def name_for(user_name)
    return user_name if user_name.blank? || !system?

    I18n.t('comvor.activity.system_actor')
  end
end
