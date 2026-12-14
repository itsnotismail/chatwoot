# frozen_string_literal: true

# Lets the agent bot change a conversation's status as the system rather than
# as itself (Comvor::ActivityActor): the Comvor api sends comvor_actor=system
# when it routes a chat to the team on a plan with no AI.
module Custom::Api::V1::Accounts::ConversationsController
  def toggle_status
    return super unless comvor_system_actor?

    Comvor::ActivityActor.as_system { super }
  end

  private

  def comvor_system_actor?
    Current.user.is_a?(AgentBot) && params[Comvor::ActivityActor::PARAM] == Comvor::ActivityActor::SYSTEM
  end
end
