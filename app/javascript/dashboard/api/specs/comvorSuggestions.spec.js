import comvorSuggestions from '../comvorSuggestions';

describe('#ComvorSuggestionsAPI', () => {
  const originalAxios = window.axios;
  const originalPath = window.location.pathname;
  const axiosMock = { get: vi.fn(), post: vi.fn() };

  beforeEach(() => {
    window.axios = axiosMock;
    window.history.pushState({}, '', '/app/accounts/3/conversations/9');
  });

  afterEach(() => {
    window.axios = originalAxios;
    window.history.pushState({}, '', originalPath);
  });

  it('reads the card of a conversation, and gives up on a dead connection', () => {
    comvorSuggestions.read(9);

    expect(axiosMock.get).toHaveBeenCalledWith(
      '/api/v1/accounts/3/conversations/9/suggestion',
      { timeout: 10000 }
    );
  });

  it.each(['send', 'dismiss', 'reason', 'note'])('posts a %s', action => {
    comvorSuggestions.press(9, 41, action, { a: 1 });

    expect(axiosMock.post).toHaveBeenCalledWith(
      `/api/v1/accounts/3/conversations/9/suggestions/41/${action}`,
      { a: 1 },
      { timeout: 20000 }
    );
  });

  // The proxy refuses a press whose body is not an object.
  it('posts an empty object when there is nothing to say', () => {
    comvorSuggestions.press(9, 41, 'dismiss');

    expect(axiosMock.post.mock.lastCall[1]).toEqual({});
  });
});
