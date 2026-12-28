require 'rails_helper'

# The Comvor api opens a pending chat with the agent bot's token, which runs
# Conversation#bot_handoff!. Upstream marks the customer as waiting from now on
# whenever nobody is recorded as waiting. That is right when the AI hands over,
# and wrong when a person has just answered, from the phone app for one: the
# chat then stood under Unattended although it was answered.
RSpec.describe 'Comvor: who waits after the bot opens a chat', type: :request do
  let(:account) { create(:account) }
  let(:agent) { create(:user, account: account, role: :agent) }
  let(:agent_bot) { create(:agent_bot, account: account) }
  let(:inbox) { create(:inbox, account: account) }
  let(:conversation) { create(:conversation, account: account, inbox: inbox, status: :pending) }
  let(:now) { Time.zone.local(2026, 1, 5, 10, 0, 0) }

  before do
    create(:inbox_member, inbox: inbox, user: agent)
    create(:agent_bot_inbox, inbox: inbox, agent_bot: agent_bot, status: 'active')
    travel_to(now - 10.minutes) { conversation }
  end

  # Not with the message factory: it gives a message without a sender a user.
  def add(minutes_ago, type, **attributes)
    travel_to(now - minutes_ago.minutes) do
      conversation.messages.create!(account: account, inbox: inbox, message_type: type, content: 'Hello', **attributes)
    end
  end

  def customer_writes(minutes_ago)
    add(minutes_ago, :incoming, sender: conversation.contact)
  end

  def bot_answers(minutes_ago)
    add(minutes_ago, :outgoing, sender: agent_bot)
  end

  # As the WhatsApp, Instagram and Messenger builders store it.
  def phone_reply(minutes_ago)
    add(minutes_ago, :outgoing, sender: nil, content_attributes: { external_echo: true })
  end

  def open_as_bot
    travel_to(now) do
      post "/api/v1/accounts/#{account.id}/conversations/#{conversation.display_id}/toggle_status",
           params: { status: 'open' }, headers: { api_access_token: agent_bot.access_token.token }, as: :json
    end
    expect(response).to have_http_status(:success)
    conversation.reload
    expect(conversation).to be_open
  end

  describe 'after a reply from the phone app' do
    before do
      customer_writes(5)
      phone_reply(1)
    end

    it 'nobody waits, and the chat is not unattended' do
      expect(conversation.messages.last.sender).to be_nil
      expect(conversation.reload.slice(:status, :waiting_since)).to eq('status' => 'pending', 'waiting_since' => nil)

      open_as_bot

      expect(conversation.waiting_since).to be_nil
      expect(account.conversations.unattended).to be_empty
    end

    it 'the next wait begins with the next message of the customer' do
      open_as_bot
      customer_writes(-3)
      expect(conversation.reload.waiting_since).to eq(now + 3.minutes)
    end

    it 'the hand-off is still announced, once' do
      events = []
      allow(Rails.configuration.dispatcher).to receive(:dispatch) { |event, *| events << event }

      open_as_bot

      expect(events.count(Conversation::CONVERSATION_BOT_HANDOFF)).to eq(1)
      expect(events.count(Conversation::CONVERSATION_OPENED)).to eq(1)
    end

    it 'a private note or an activity line after it changes nothing' do
      add(0.5, :outgoing, sender: agent, private: true)
      add(0.4, :activity, sender: nil)
      open_as_bot
      expect(conversation.waiting_since).to be_nil
    end

    it 'an automation message after it counts as before: the customer waits' do
      add(0.5, :outgoing, sender: nil, content_attributes: { automation_rule_id: 1 })
      open_as_bot
      expect(conversation.waiting_since).to eq(now)
    end
  end

  # The takeover opens the chat with such a reply, so it was given back to the bot.
  it 'nobody waits after a reply from the dashboard' do
    customer_writes(5)
    add(2, :outgoing, sender: agent)
    travel_to(now - 1.minute) { conversation.reload.update!(status: :pending) }

    open_as_bot

    expect(conversation.waiting_since).to be_nil
  end

  describe 'when the AI hands over' do
    it 'the customer waits from now on, if the bot answered last' do
      customer_writes(5)
      bot_answers(4)
      expect(conversation.reload.waiting_since).to be_nil
      open_as_bot
      expect(conversation.waiting_since).to eq(now)
    end

    it 'the customer waits since their own message, if that is the last' do
      phone_reply(6)
      customer_writes(5)
      open_as_bot
      expect(conversation.waiting_since).to eq(now - 5.minutes)
    end

    it 'the private note of a person is no answer' do
      customer_writes(5)
      bot_answers(4)
      add(1, :outgoing, sender: agent, private: true)
      open_as_bot
      expect(conversation.waiting_since).to eq(now)
    end
  end

  it 'the customer waits in a chat without messages' do
    conversation.update!(waiting_since: nil)
    open_as_bot
    expect(conversation.waiting_since).to eq(now)
  end
end
