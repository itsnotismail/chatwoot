# frozen_string_literal: true

# The dashboard's suggestion card. comvor-api does the work (its
# docs/contracts/reply-suggestions.md); this passes the card's calls on and its
# answers back unchanged.
#
# comvor-api believes what is said here about who pressed, so the user, their
# role and whether the chat is assigned come from the session and the database.
# Of the request only the conversation, the suggestion id and the fields the
# contract lets a person send go on.
class Comvor::ReplySuggestionsController < Api::V1::Accounts::BaseController
  # What a person or the AI wrote, kept out of the request log. A reason is one
  # of five words from the card, but any text from another client.
  UNLOGGED_PARAMS = %w[text title content reason].freeze
  BOOLEANS = [true, false].freeze

  before_action :require_one_identity
  before_action :require_proxy
  before_action :fetch_conversation

  def show
    relay(Net::HTTP::Get, 'suggestion', headers: newest_message_headers)
  end

  def deliver
    press('send', 'text', 'actions', headers: newest_message_headers)
  end

  def dismiss
    press('dismiss')
  end

  def reason
    press('reason', 'reason')
  end

  def note
    press('note', 'title', 'content')
  end

  private

  # The request log is written before any callback runs, so the filter has to
  # be in place here. It is this request's alone.
  def process_action(*)
    request.set_header('action_dispatch.parameter_filter', Array(request.get_header('action_dispatch.parameter_filter')) + UNLOGGED_PARAMS)
    super
  end

  # A session and an access token of two different people would make the
  # account role one person's and the user id the other's.
  def require_one_identity
    render_unauthorized('You are not authorized to access this account') unless Current.account_user&.user_id == Current.user&.id
  end

  def require_proxy
    render_not_found unless Comvor::PortalFork.enabled?
  end

  # A conversation this person may not see answers as one that is not there.
  def fetch_conversation
    @conversation = Current.account.conversations.find_by(display_id: params[:conversation_id])
    render_not_found unless @conversation && ConversationPolicy.new(pundit_user, @conversation).show?
  end

  def press(action, *fields, headers: {})
    return render_bad_request unless json_object?

    body = request.request_parameters.slice(*fields)
    return render_bad_request unless well_formed?(body)

    body['actions'] = body['actions'].map { |item| item.slice('kind', 'picked') } if body['actions']
    relay(Net::HTTP::Post, "suggestions/#{params[:id]}/#{action}", body: body, headers: headers)
  end

  # Of any other body Rails makes parameters that lack the person's changes.
  def json_object?
    request.media_type == 'application/json' && request.raw_post.lstrip.start_with?('{')
  end

  # A value of the wrong shape refuses the press: left out, a send would go
  # without the person's edit or unticked box.
  def well_formed?(body)
    body.all? { |key, value| key == 'actions' ? well_formed_actions?(value) : scalar?(value) }
  end

  def well_formed_actions?(actions)
    return true if actions.nil?

    actions.is_a?(Array) && actions.all? { |item| item.is_a?(Hash) && item['kind'].is_a?(String) && BOOLEANS.include?(item['picked']) }
  end

  def scalar?(value)
    !value.is_a?(Hash) && !value.is_a?(Array)
  end

  def relay(verb, suffix, body: nil, headers: {})
    path = "accounts/#{Current.account.id}/conversations/#{@conversation.display_id}/#{suffix}"
    render_answer(Comvor::SuggestionsProxy.call(verb, path, headers: identity_headers.merge(headers), body: body))
  end

  def identity_headers
    { 'X-Comvor-User-Id' => Current.user.id.to_s,
      'X-Comvor-User-Role' => Current.account_user.role,
      'X-Comvor-Assigned' => @conversation.assignee_id.present?.to_s }
  end

  # The browser shows a customer's message before comvor-api has it. Knowing
  # which one is the newest, comvor-api neither offers nor sends an answer to an
  # older one. It never gets a private message, so that is not the newest.
  # "+ 0" keeps the planner on this conversation's own messages: for
  # a plain ORDER BY id LIMIT 1 it may walk the whole table from its end.
  def newest_message_headers
    id, created_at = @conversation.messages.incoming.where(private: false).reorder(Arel.sql('messages.id + 0 DESC')).pick(:id, :created_at)
    return {} unless id

    { 'X-Comvor-Newest-Message-Id' => id.to_s, 'X-Comvor-Newest-Message-At' => created_at.to_i.to_s }
  end

  def render_answer(answer)
    response.headers['Cache-Control'] = 'no-store'
    return render json: { error: 'unavailable' }, status: :service_unavailable unless answer
    return head(answer.status) unless answer.body

    response.headers['Retry-After'] = answer.retry_after if answer.retry_after
    render json: answer.body, status: answer.status
  end

  def render_bad_request
    render json: { error: 'bad_request' }, status: :bad_request
  end

  def render_not_found
    render json: { error: 'not_found' }, status: :not_found
  end
end
