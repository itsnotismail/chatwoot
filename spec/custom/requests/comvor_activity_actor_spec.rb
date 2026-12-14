require 'rails_helper'

# On a plan with no AI the Comvor api routes a chat to the team with the agent
# bot's token. The activity lines must not credit the AI ("reopened by Comvor
# AI", "Assigned to ... by Comvor AI"): with comvor_actor=system they name
# "Comvor". Without it, and for anyone but an agent bot, nothing changes.
RSpec.describe 'Comvor: activity lines for a change the bot makes as the system', type: :request do
  let(:account) { create(:account) }
  let(:agent) { create(:user, account: account, role: :agent) }
  let(:agent_bot) { create(:agent_bot, account: account, name: 'Comvor AI') }
  let(:inbox) { create(:inbox, account: account) }
  let(:conversation) { create(:conversation, account: account, inbox: inbox, status: :pending) }
  let(:toggle_url) { "/api/v1/accounts/#{account.id}/conversations/#{conversation.display_id}/toggle_status" }
  let(:bot_headers) { { api_access_token: agent_bot.access_token.token } }

  before do
    create(:inbox_member, inbox: inbox, user: agent)
    create(:agent_bot_inbox, inbox: inbox, agent_bot: agent_bot, status: 'active')
  end

  def activity(content)
    have_been_enqueued.with(conversation, { account_id: account.id, inbox_id: inbox.id, message_type: :activity, content: content })
  end

  it 'names Comvor, not the bot, when the bot hands a chat to the team as the system' do
    post toggle_url, params: { status: 'open', comvor_actor: 'system' }, headers: bot_headers, as: :json

    expect(response).to have_http_status(:success)
    expect(conversation.reload.status).to eq('open')
    expect(Conversations::ActivityMessageJob).to activity('Conversation was reopened by Comvor')
    expect(Conversations::ActivityMessageJob).not_to activity('Conversation was reopened by Comvor AI')
  end

  it 'still names the bot for an AI hand-off (no comvor_actor)' do
    post toggle_url, params: { status: 'open' }, headers: bot_headers, as: :json

    expect(response).to have_http_status(:success)
    expect(Conversations::ActivityMessageJob).to activity('Conversation was reopened by Comvor AI')
  end

  it 'ignores comvor_actor from a person: an agent cannot hide their own name' do
    post toggle_url, params: { status: 'open', comvor_actor: 'system' }, headers: agent.create_new_auth_token, as: :json

    expect(response).to have_http_status(:success)
    expect(Conversations::ActivityMessageJob).to activity("Conversation was reopened by #{agent.name}")
    expect(Conversations::ActivityMessageJob).not_to activity('Conversation was reopened by Comvor')
  end

  it 'ignores any other comvor_actor value' do
    post toggle_url, params: { status: 'open', comvor_actor: 'Someone else' }, headers: bot_headers, as: :json

    expect(Conversations::ActivityMessageJob).to activity('Conversation was reopened by Comvor AI')
  end

  # The assignment the open triggers (round-robin) runs in the same request
  # and passes Current.user.name, not determine_user_name.
  describe 'the assignment and team lines of the same change' do
    before { Current.user = agent_bot }
    after { Current.reset }

    it 'name Comvor while the bot acts as the system' do
      Comvor::ActivityActor.as_system { conversation.update!(assignee: agent) }
      expect(Conversations::ActivityMessageJob).to activity("Assigned to #{agent.name} by Comvor")
    end

    it 'name Comvor for a team assignment too' do
      team = create(:team, account: account, name: 'support')
      Comvor::ActivityActor.as_system { conversation.update!(team: team) }
      expect(Conversations::ActivityMessageJob).to activity('Assigned to support by Comvor')
    end

    it 'never rename a person, even inside the block' do
      Current.user = agent
      Comvor::ActivityActor.as_system { conversation.update!(priority: :high) }
      expect(Conversations::ActivityMessageJob).to activity("#{agent.name} set the priority to high")
    end

    it 'name the bot otherwise, and the flag does not leak past the block' do
      Comvor::ActivityActor.as_system { nil }
      conversation.update!(assignee: agent)
      expect(Conversations::ActivityMessageJob).to activity("Assigned to #{agent.name} by Comvor AI")
    end
  end
end
