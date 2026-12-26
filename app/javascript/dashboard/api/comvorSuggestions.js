/* global axios */
import ApiClient from './ApiClient';

// The fork's own proxy gives up on comvor-api after 8 seconds. This is for a
// phone that lost its connection: without it a press would never end.
const OPTIONS = { timeout: 20000 };

// Contract: docs/contracts/reply-suggestions.md in comvor-api. The Rails side
// is Comvor::ReplySuggestionsController.
class ComvorSuggestionsAPI extends ApiClient {
  constructor() {
    super('conversations', { accountScoped: true });
  }

  read(conversationId) {
    return axios.get(`${this.url}/${conversationId}/suggestion`, OPTIONS);
  }

  press(conversationId, suggestionId, action, body = {}) {
    return axios.post(
      `${this.url}/${conversationId}/suggestions/${suggestionId}/${action}`,
      body,
      OPTIONS
    );
  }
}

export default new ComvorSuggestionsAPI();
