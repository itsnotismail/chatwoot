# frozen_string_literal: true

# Names the system, not the bot, in the activity lines of a change the agent
# bot makes as the system (Comvor::ActivityActor). Status, priority and label
# lines take their name from determine_user_name; assignment and team lines
# from AssignmentHandler#process_assignment_activities, which passes
# Current.user.name.
module Custom::ActivityMessageHandler
  private

  def determine_user_name
    Comvor::ActivityActor.name_for(super)
  end

  def create_assignee_change_activity(user_name)
    super(Comvor::ActivityActor.name_for(user_name))
  end

  def create_team_change_activity(user_name)
    super(Comvor::ActivityActor.name_for(user_name))
  end
end
