/* global axios */
import ApiClient from './ApiClient';

// The fork's own proxy gives up on comvor-api after 8 seconds. These are for a
// phone that lost its connection: without them a call would never end. Send
// waits for a read, so that ends sooner; a press gets more time to arrive.
const READ_OPTIONS = { timeout: 10000 };
const PRESS_OPTIONS = { timeout: 20000 };

// Contract: docs/contracts/reply-suggestions.md in comvor-api. The Rails side
// is Comvor::ReplySuggestionsController.
class ComvorSuggestionsAPI extends ApiClient {
  constructor() {
    super('conversations', { accountScoped: true });
  }

  read(conversationId) {
    return axios.get(`${this.url}/${conversationId}/suggestion`, READ_OPTIONS);
  }

  press(conversationId, suggestionId, action, body = {}) {
    return axios.post(
      `${this.url}/${conversationId}/suggestions/${suggestionId}/${action}`,
      body,
      PRESS_OPTIONS
    );
  }
}

export default new ComvorSuggestionsAPI();
