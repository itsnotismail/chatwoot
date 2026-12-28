require 'rails_helper'

# A person approves a message of the AI in the suggestion card. The Comvor api
# sends it as the bot, with content_attributes.approved_by_user_id, and the
# dashboard shows the team who it was. The customer's widget can read the
# attributes of a message, so it is an id and never a name.
RSpec.describe 'Comvor: who approved a message of the AI', type: :request do
  let(:account) { create(:account) }
  let(:agent) { create(:user, account: account, role: :agent, name: 'Adam Approver') }
  let(:agent_bot) { create(:agent_bot, account: account, name: 'Comvor AI') }
  let(:web_widget) { create(:channel_widget, account: account) }
  let(:inbox) { web_widget.inbox }
  let(:contact) { create(:contact, account: account) }
  let(:contact_inbox) { create(:contact_inbox, contact: contact, inbox: inbox) }
  let(:conversation) { create(:conversation, account: account, inbox: inbox, contact: contact, contact_inbox: contact_inbox) }
  let(:url) { "/api/v1/accounts/#{account.id}/conversations/#{conversation.display_id}/messages" }
  let(:bot_headers) { { api_access_token: agent_bot.access_token.token } }

  before do
    create(:inbox_member, inbox: inbox, user: agent)
    create(:agent_bot_inbox, inbox: inbox, agent_bot: agent_bot, status: 'active')
  end

  def message_for_the_team
    get url, headers: agent.create_new_auth_token, as: :json
    response.parsed_body['payload'].last
  end

  def message_for_the_customer
    token = Widget::TokenService.new(payload: { source_id: contact_inbox.source_id, inbox_id: inbox.id }).generate_token
    get '/api/v1/widget/messages', params: { website_token: web_widget.website_token }, headers: { 'X-Auth-Token' => token }, as: :json
    response.parsed_body['payload'].last
  end

  it 'is stored, and returned to the bot and to the team' do
    post url, params: { content: 'We deliver.', content_attributes: { approved_by_user_id: agent.id } }, headers: bot_headers, as: :json

    expect(response).to have_http_status(:success)
    expect(response.parsed_body['content_attributes']).to eq('approved_by_user_id' => agent.id)
    message = conversation.messages.last
    expect(message.sender).to eq(agent_bot)
    expect(message.reload.push_event_data[:content_attributes]).to eq('approved_by_user_id' => agent.id)
    expect(message_for_the_team['content_attributes']).to eq('approved_by_user_id' => agent.id)
  end

  it 'stands beside the choices of a message with buttons, also after a tap' do
    items = [{ title: 'Confirm order', value: 'confirm' }]
    post url, params: { content: 'Place it?', content_type: 'input_select',
                        content_attributes: { items: items, approved_by_user_id: agent.id } }, headers: bot_headers, as: :json
    conversation.messages.last.update!(submitted_values: items)

    expect(message_for_the_team['content_attributes']).to include('approved_by_user_id' => agent.id,
                                                                  'submitted_values' => [items.first.stringify_keys])
  end

  it 'is stored for a photo, which comes as a form' do
    file = fixture_file_upload(Rails.root.join('spec/assets/avatar.png'), 'image/png')
    post url, params: { content: 'The blue one', attachments: [file], content_attributes: { approved_by_user_id: agent.id }.to_json },
              headers: bot_headers

    expect(response).to have_http_status(:success)
    expect(message_for_the_team['content_attributes']).to eq('approved_by_user_id' => agent.id)
  end

  it 'reaches the widget as an id, without the name' do
    post url, params: { content: 'We deliver.', content_attributes: { approved_by_user_id: agent.id } }, headers: bot_headers, as: :json

    seen = message_for_the_customer
    expect(seen['content']).to eq('We deliver.')
    expect(seen['sender']['name']).to eq('Comvor AI')
    expect(response.body).not_to include('Adam')
  end
end
