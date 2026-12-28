import { readFileSync } from 'fs';
import { flushPromises, mount, shallowMount } from '@vue/test-utils';
import { createStore } from 'vuex';
import comvorSuggestions from 'dashboard/api/comvorSuggestions';
import { CHATWOOT_RESET } from 'dashboard/constants/appEvents';
import draftMessages from 'dashboard/store/modules/draftMessages';
import { BUS_EVENTS } from 'shared/constants/busEvents';
import { emitter } from 'shared/helpers/mitt';
import ComvorSuggestionCard from '../ComvorSuggestionCard.vue';
import MessagesView from '../MessagesView.vue';

vi.mock('dashboard/api/comvorSuggestions', () => ({
  default: { read: vi.fn(), press: vi.fn() },
}));
// Part of the conversation view, and not about the card.
vi.mock('dashboard/composables/useLabelSuggestions', () => ({
  useLabelSuggestions: () => ({}),
}));

const fixture = name =>
  JSON.parse(readFileSync(`spec/fixtures/comvor_suggestions/${name}.json`));

const failure = (status, data) =>
  Object.assign(new Error('failed'), { response: { status, data } });

const askToWait = seconds => {
  const error = failure(429, {});
  error.response.headers = { 'retry-after': String(seconds) };
  return error;
};

const later = () => {
  const promise = {};
  promise.wait = new Promise((resolve, reject) => {
    Object.assign(promise, { resolve, reject });
  });
  return promise;
};

const INCOMING = 0;
const OUTGOING = 1;

// Every test has its own account and chat: what a chat keeps outlives a card.
let nextId = 100;
let accountId;
let chatId;
let otherChatId;
let store;
let wrapper;
let replyBox;

const buildStore = () =>
  createStore({
    state: {
      accountId,
      selectedId: chatId,
      chats: {},
      signature: '',
      typing: [],
    },
    actions: { fetchAllAttachments: () => {} },
    getters: {
      getSelectedChat: state => state.chats[state.selectedId] || {},
      getCurrentAccountId: state => state.accountId,
      getMessageSignature: state => state.signature,
      'inboxes/getInbox': () => () => ({ channel_type: 'Channel::Whatsapp' }),
      // For the conversation view around the card.
      getCurrentUserID: () => 1,
      'conversationTypingStatus/getUserList': state => () => state.typing,
    },
    mutations: {
      select: (state, id) => {
        state.selectedId = id;
      },
      chat: (state, { id, ...changes }) => {
        state.chats = {
          ...state.chats,
          [id]: { ...state.chats[id], id, ...changes },
        };
      },
      sign: (state, signature) => {
        state.signature = signature;
      },
      type: (state, names) => {
        state.typing = names.map(name => ({ name }));
      },
    },
    modules: {
      draftMessages: {
        ...draftMessages,
        state: () => ({ records: {}, replyEditorMode: 'REPLY' }),
      },
    },
  });

let messageId = 1000;
const message = (type = INCOMING, id = undefined) => {
  messageId += 1;
  return { id: id ?? messageId, message_type: type };
};
const newMessage = (id, type = INCOMING, messageKey = undefined) => {
  const { messages } = store.state.chats[id];
  store.commit('chat', {
    id,
    messages: [...messages, message(type, messageKey)],
  });
};

const draftKey = (id = chatId) => `draft-${id}-REPLY`;
const writeOwn = (text, id = chatId) =>
  store.dispatch('draftMessages/set', { key: draftKey(id), message: text });

const reads = () => comvorSuggestions.read.mock.calls.length;
const presses = action =>
  comvorSuggestions.press.mock.calls.filter(call => call[2] === action);
const answer = (name, edit = () => {}) => {
  const data = fixture(name);
  edit(data);
  return { data };
};
const reading = (name, edit) =>
  comvorSuggestions.read.mockImplementation(async () => answer(name, edit));

const pass = async ms => {
  await vi.advanceTimersByTimeAsync(ms);
  await flushPromises();
};
const settled = () => pass(1000);

const mountCard = async () => {
  wrapper = mount(ComvorSuggestionCard, {
    attachTo: document.body,
    global: { plugins: [store] },
  });
  await flushPromises();
};
const show = async (name, edit) => {
  reading(name, edit);
  await mountCard();
  await settled();
};

const card = () => wrapper.find('[data-comvor-suggestion]');
const view = () => (card().exists() ? card().attributes('data-view') : 'none');
const button = label =>
  wrapper.findAll('button').find(item => item.text() === label);
const labels = () =>
  wrapper
    .findAll('button')
    .map(item => item.text())
    .filter(Boolean);
const click = async label => {
  await button(label).trigger('click');
  await flushPromises();
};
const input = () => wrapper.find('[data-testid="suggestion-input"]');
const news = () => wrapper.find('[data-testid="suggestion-news"]').text();

const setTab = async state => {
  vi.spyOn(document, 'visibilityState', 'get').mockReturnValue(state);
  document.dispatchEvent(new Event('visibilitychange'));
  await flushPromises();
};

// jsdom has no layout: everything is in view, unless a test says otherwise.
let isInView;
let lookers;
class Looker {
  constructor(callback) {
    this.callback = callback;
  }

  look() {
    if (this.element)
      this.callback([
        { target: this.element, intersectionRatio: isInView ? 1 : 0.4 },
      ]);
  }

  observe(element) {
    this.element = element;
    lookers.add(this);
    this.look();
  }

  disconnect() {
    lookers.delete(this);
  }
}

beforeEach(() => {
  isInView = true;
  lookers = new Set();
  vi.stubGlobal('IntersectionObserver', Looker);
  vi.useFakeTimers();
  localStorage.clear();
  nextId += 10;
  accountId = nextId;
  chatId = nextId + 1;
  otherChatId = nextId + 2;
  store = buildStore();
  [chatId, otherChatId].forEach(id =>
    store.commit('chat', {
      id,
      status: 'open',
      inbox_id: 1,
      messages: [message()],
      updated_at: 1,
    })
  );
  comvorSuggestions.press.mockResolvedValue({ data: { state: 'sending' } });
  // As the real reply box does: the text lands in its editor, and its draft is
  // saved half a second later.
  replyBox = vi.fn(text => {
    const key = `draft-${store.state.selectedId}-REPLY`;
    const before = store.getters['draftMessages/get'](key);
    setTimeout(
      () =>
        store.dispatch('draftMessages/set', { key, message: before + text }),
      500
    );
  });
  emitter.on(BUS_EVENTS.INSERT_INTO_NORMAL_EDITOR, replyBox);
});

afterEach(() => {
  emitter.off(BUS_EVENTS.INSERT_INTO_NORMAL_EDITOR, replyBox);
  wrapper?.unmount();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('one example of every state', () => {
  it('none: shows nothing', async () => {
    await show('none');
    expect(view()).toBe('none');
    expect(wrapper.text()).toBe('');
  });

  it.each([
    ['writing', 'writing', 'Comvor is writing a reply…', []],
    ['sending_order', 'placing', 'Placing the order…', []],
    [
      'notice_customer_wrote_again',
      'notice',
      'The customer wrote again. A new suggestion is on its way.',
      [],
    ],
    [
      'notice_already_answered',
      'notice',
      'A colleague already answered this.',
      [],
    ],
    ['notice_limit_reached', 'notice', 'AI limit', []],
    ['notice_window_closed', 'notice', '24 hours', []],
    ['notice_no_answer', 'notice', 'no good answer', ['Dismiss']],
    ['notice_mode_changed', 'notice', '', ['Dismiss']],
    ['notice_action_failed', 'notice', '', ['Dismiss']],
    ['notice_update_app', 'notice', 'needs a newer version', ['Dismiss']],
  ])('%s is one line', async (name, shown, text, buttons) => {
    await show(name);
    expect(view()).toBe(shown);
    expect(card().text()).toContain(text || fixture(name).notice.message);
    expect(card().text()).not.toContain('Comvor suggestion');
    expect(labels()).toEqual(buttons);
  });

  it.each([
    'notice_price_changed',
    'notice_out_of_stock',
    'notice_confirm_again',
    'notice_ewity_refused',
    'notice_ewity_unknown',
    'notice_fee_quote_needed',
  ])('%s is a warning box with Dismiss only', async name => {
    await show(name);
    const { title, message: text } = fixture(name).notice;
    const warning = wrapper.find('[data-testid="suggestion-warning"]').text();
    expect(warning).toContain(title);
    expect(warning).toContain(text);
    expect(card().text()).toContain('Comvor suggestion');
    expect(labels()).toEqual(['Dismiss']);
  });

  it.each([
    'unknown_state',
    'unknown_kind',
    'unknown_part_type',
    'unknown_action_kind',
    'unknown_notice_code',
  ])('%s shows only the update message', async name => {
    await show(name);
    expect(view()).toBe('notice');
    expect(card().text()).toContain(
      fixture('notice_update_app').notice.message
    );
    expect(labels()).toEqual(['Dismiss']);

    await click('Dismiss');
    expect(view()).toBe('none');
    expect(comvorSuggestions.press).not.toHaveBeenCalled();
  });

  it.each([
    ['ready_reply', ['Dismiss', 'Edit', 'Send']],
    ['ready_reply_long', ['Dismiss', 'Edit', 'Send']],
    ['ready_reply_dhivehi_unchecked', ['Dismiss', 'Edit', 'Send']],
    ['ready_reply_handover', ['Dismiss', 'Edit', 'Send']],
    ['ready_reply_close', ['Dismiss', 'Edit', 'Send']],
    ['ready_reply_with_actions', ['Dismiss', 'Edit', 'Send']],
    ['ready_reply_with_photo_and_buttons', ['Dismiss', 'Edit', 'Send']],
    ['ready_order_summary', ['Dismiss', 'Edit', 'Send']],
    ['ready_order_summary_after_refusal', ['Dismiss', 'Send']],
    ['ready_order', ['Dismiss', 'Send and place order']],
    ['ready_order_free_pickup', ['Dismiss', 'Send and place order']],
    ['ready_order_payment_link', ['Dismiss', 'Send and place order']],
    ['ready_order_long', ['+2 more items', 'Dismiss', 'Send and place order']],
    ['ready_new_total', ['Dismiss', 'Send']],
  ])('%s shows every part the customer gets', async (name, buttons) => {
    await show(name);
    const { customer_gets: parts, actions } = fixture(name).suggestion;
    expect(view()).toBe('card');
    expect(labels()).toEqual(buttons);

    const texts = wrapper
      .findAll('[data-testid="suggestion-text"]')
      .map(item => item.element.textContent);
    expect(texts).toEqual(
      parts
        .filter(part => part.type === 'text' && !part.order_box)
        .map(part => part.text)
    );
    parts
      .filter(part => part.type === 'buttons')
      .flatMap(part => part.options)
      .forEach(option => expect(card().text()).toContain(option));
    parts
      .filter(part => part.type === 'photo')
      .forEach(part => {
        const image = wrapper.find('img');
        expect(image.attributes('src')).toBe(part.url);
        expect(image.attributes('alt')).toBe(part.label);
        expect(card().text()).toContain(`Photo: ${part.label}`);
      });
    expect(
      wrapper
        .findAll('[data-testid="suggestion-action"]')
        .map(item => item.text())
    ).toEqual(actions.map(action => action.line));
  });

  it('sending: the button says so and cannot be pressed', async () => {
    await show('sending');
    expect(labels()).toEqual(['Dismiss', 'Edit', 'Sending…']);
    await click('Sending…');
    await click('Dismiss');
    await click('Edit');
    expect(comvorSuggestions.press).not.toHaveBeenCalled();
    expect(view()).toBe('card');
  });

  it('an order: the box, then the message with its marked pieces', async () => {
    await show('ready_order_payment_link');
    expect(card().text()).toContain('Mary said yes to this order at 10:14.');
    expect(card().text()).toContain('Then the customer gets:');
    const box = wrapper.find('[data-testid="suggestion-order"]').text();
    expect(box).toContain('Baby cot (white) × 1');
    expect(box).toContain('MVR 350');
    expect(box).toContain('Pay: card');
    expect(box).toContain('Total MVR 450');
    expect(
      wrapper.findAll('.bg-n-slate-4.rounded').map(item => item.text())
    ).toEqual(['(order number)', '(payment link)']);
  });

  it('a long order: four lines when narrow, all of them after a press', async () => {
    await show('ready_order_long');
    const hidden = () =>
      wrapper
        .findAll('[data-testid="suggestion-order-line"]')
        .filter(item => item.classes().includes('hidden')).length;
    expect(hidden()).toBe(2);
    expect(
      wrapper.find('[data-testid="suggestion-more-items"]').element
        .parentElement.textContent
    ).toContain('MVR 75');

    await click('+2 more items');
    expect(hidden()).toBe(0);
    expect(button('+2 more items')).toBeUndefined();
  });

  it('shows a refusal above the new summary, but not a one-line one', async () => {
    await show('ready_order_summary_after_refusal');
    expect(card().text()).toContain('Baby cot is now MVR 380 (was 350).');
    wrapper.unmount();

    await show('ready_reply', data => {
      data.notice = fixture('notice_customer_wrote_again').notice;
    });
    expect(card().text()).not.toContain('The customer wrote again');
  });

  it('shows text as text, never as HTML', async () => {
    const evil = '<img src=x onerror=alert(1)><b>bold</b>';
    await show('ready_reply_handover', ({ suggestion }) => {
      suggestion.text = evil;
      suggestion.customer_gets = [
        { type: 'text', text: evil, locked: false },
        { type: 'buttons', options: [evil] },
        { type: 'photo', url: 'https://example.com/a.jpg', caption: evil },
      ];
      suggestion.actions[0].line = evil;
      suggestion.based_on = evil;
    });
    await wrapper.find('[aria-label="Why this?"]').trigger('click');
    expect(card().findAll('b')).toHaveLength(0);
    expect(card().findAll('img')).toHaveLength(1);
    expect(card().text()).toContain(evil);
  });

  it('has no Send and no Edit when the chat takes no reply', async () => {
    await show('ready_reply', data => {
      data.suggestion.can_reply = false;
    });
    expect(labels()).toEqual(['Dismiss']);
  });

  it('opens what the suggestion is based on', async () => {
    await show('ready_reply');
    const why = wrapper.find('[aria-label="Why this?"]');
    expect(why.attributes('aria-expanded')).toBe('false');
    expect(card().text()).not.toContain('Based on:');
    await why.trigger('click');
    expect(why.attributes('aria-expanded')).toBe('true');
    expect(card().text()).toContain('Based on: your notes, Haircut prices');
  });
});

describe('one press, one request', () => {
  it('sends once on a double click, and without a body when nothing changed', async () => {
    const slow = later();
    comvorSuggestions.press.mockReturnValue(slow.wait);
    await show('ready_reply');

    button('Send').element.click();
    button('Send').element.click();
    await flushPromises();
    await click('Sending…');

    expect(comvorSuggestions.press.mock.calls).toEqual([
      [chatId, 41, 'send', {}],
    ]);
  });

  it('ignores Enter while it is held down, and keeps Enter from the page', async () => {
    const onPage = vi.fn();
    document.addEventListener('keydown', onPage);
    await show('ready_reply');
    const press = repeat => {
      const event = new KeyboardEvent('keydown', {
        key: 'Enter',
        repeat,
        bubbles: true,
        cancelable: true,
      });
      (input().exists() ? input() : button('Edit')).element.dispatchEvent(
        event
      );
      return event.defaultPrevented;
    };

    expect(press(false)).toBe(false);
    expect(press(true)).toBe(true);
    // The held key reaches the text box that opened, and adds no lines to it.
    await click('Edit');
    expect(press(true)).toBe(true);
    // A new press of Enter in the text is an ordinary new line, held or not.
    expect(press(false)).toBe(false);
    expect(press(true)).toBe(false);
    expect(onPage).not.toHaveBeenCalled();
    document.removeEventListener('keydown', onPage);
  });

  it('does not take a second click on Edit for a press on what replaces it', async () => {
    await show('ready_reply');
    await click('Edit');
    await click('Send');
    await click('Cancel');
    expect(comvorSuggestions.press).not.toHaveBeenCalled();
    expect(view()).toBe('edit');

    await settled();
    await click('Send');
    expect(presses('send')).toHaveLength(1);
  });

  it('holds the button for a moment when another card takes its place', async () => {
    await show('ready_reply');
    reading('ready_order');
    comvorSuggestions.read.mockResolvedValue(
      answer('ready_order', data => {
        data.suggestion.id = 42;
      })
    );
    newMessage(chatId);
    await flushPromises();

    await click('Send and place order');
    await click('Dismiss');
    expect(comvorSuggestions.press).not.toHaveBeenCalled();
    expect(button('Send and place order').attributes('aria-disabled')).toBe(
      'true'
    );

    await settled();
    await click('Send and place order');
    expect(presses('send')).toEqual([[chatId, 42, 'send', {}]]);
  });

  it('is still sending after another chat was looked at, and asks once', async () => {
    const slow = later();
    comvorSuggestions.press.mockReturnValue(slow.wait);
    await show('ready_reply');
    await click('Send');

    reading('none');
    store.commit('select', otherChatId);
    await settled();
    expect(view()).toBe('none');

    reading('ready_reply');
    store.commit('select', chatId);
    await settled();
    expect(labels()).toContain('Sending…');
    await click('Sending…');
    expect(presses('send')).toHaveLength(1);

    reading('none');
    slow.resolve({ data: { state: 'sending' } });
    await pass(2000);
    expect(view()).toBe('none');
    expect(news()).toBe('Sent.');
  });

  it('is still sending after the card itself was gone', async () => {
    const slow = later();
    comvorSuggestions.press.mockReturnValue(slow.wait);
    await show('ready_order');
    await click('Send and place order');
    expect(view()).toBe('placing');
    wrapper.unmount();

    await mountCard();
    await settled();
    expect(view()).toBe('placing');
    expect(presses('send')).toHaveLength(1);
  });

  it('dismisses once, and never sends after that', async () => {
    const slow = later();
    comvorSuggestions.press.mockReturnValue(slow.wait);
    await show('ready_reply');
    await click('Dismiss');
    await click('Dismiss');
    await click('Send');
    expect(comvorSuggestions.press.mock.calls).toEqual([
      [chatId, 41, 'dismiss', undefined],
    ]);
  });
});

describe('what a press came to', () => {
  it('waits, polls, and says Sent only when it was sent', async () => {
    await show('ready_reply');
    reading('sending');
    await click('Send');
    expect(labels()).toContain('Sending…');
    const before = reads();
    await pass(1900);
    expect(reads()).toBe(before);
    await pass(100);
    expect(reads()).toBe(before + 1);
    expect(news()).toBe('Sending…');

    reading('none');
    await pass(2000);
    expect(view()).toBe('none');
    expect(news()).toBe('Sent.');
  });

  it('shows the card again when the press was given back', async () => {
    await show('ready_reply');
    await click('Send');
    await pass(2000);
    expect(labels()).toEqual(['Dismiss', 'Edit', 'Send']);
    expect(news()).not.toBe('Sent.');
  });

  it('shows a refusal, at once or later, and does not say Sent', async () => {
    comvorSuggestions.press.mockRejectedValue(
      failure(409, fixture('send_409_stale'))
    );
    await show('ready_reply');
    await click('Send');
    expect(card().text()).toContain('The customer wrote again.');
    wrapper.unmount();

    comvorSuggestions.press.mockResolvedValue({ data: { state: 'sending' } });
    await show('ready_order');
    reading('notice_price_changed');
    await click('Send and place order');
    await pass(2000);
    expect(card().text()).toContain('No order was placed and nothing was sent');
    expect(news()).toContain('No order was placed and nothing was sent');
  });

  it('reads the state before anything else after a lost connection', async () => {
    comvorSuggestions.press.mockRejectedValue(new Error('Network Error'));
    await show('ready_reply');
    await click('Send');
    expect(card().text()).toContain("Couldn't reach Comvor.");
    expect(labels()).toEqual(['Try again']);
    const before = reads();
    await pass(60000);
    expect(reads()).toBe(before);

    // It had arrived after all.
    reading('sending');
    await click('Try again');
    expect(labels()).toContain('Sending…');
    expect(presses('send')).toHaveLength(1);
  });

  it.each([401, 404, 429, 500, 503])(
    'treats a %s to a send as unreachable',
    async status => {
      comvorSuggestions.press.mockRejectedValue(
        failure(status, { error: 'x' })
      );
      await show('ready_reply');
      await click('Send');
      expect(labels()).toEqual(['Try again']);
    }
  );
});

describe('switching chats', () => {
  it('drops an answer for the chat before', async () => {
    const slow = later();
    comvorSuggestions.read.mockReturnValue(slow.wait);
    await mountCard();

    reading('none');
    store.commit('select', otherChatId);
    await settled();
    slow.resolve(answer('ready_reply'));
    await settled();

    expect(view()).toBe('none');
    expect(wrapper.text()).toBe('');
  });

  it('shows nothing of the chat before while the next one loads', async () => {
    await show('ready_reply');
    comvorSuggestions.read.mockReturnValue(later().wait);
    store.commit('select', otherChatId);
    await flushPromises();
    expect(view()).toBe('none');
  });

  it('keeps the outcome of a press in its own chat', async () => {
    const slow = later();
    comvorSuggestions.press.mockReturnValue(slow.wait);
    await show('ready_reply');
    await click('Send');

    reading('ready_order', data => {
      data.suggestion.id = 77;
    });
    store.commit('select', otherChatId);
    await settled();
    slow.reject(failure(409, fixture('send_409_stale')));
    await settled();

    expect(card().text()).not.toContain('The customer wrote again');
    await click('Send and place order');
    expect(presses('send')[1]).toEqual([otherChatId, 77, 'send', {}]);
  });

  it('keeps typed text for when the person comes back', async () => {
    await show('ready_reply');
    await click('Edit');
    await input().setValue('My own words');
    store.commit('select', otherChatId);
    await settled();
    expect(input().exists()).toBe(false);

    store.commit('select', chatId);
    await settled();
    expect(input().element.value).toBe('My own words');
    await click('Send');
    expect(presses('send')).toEqual([
      [chatId, 41, 'send', { text: 'My own words' }],
    ]);
  });
});

describe('editing', () => {
  // Its negative margins would cut the edge of the text field.
  it('has no group of actions when there are none', async () => {
    const group = () => wrapper.find('[data-testid="suggestion-actions"]');
    await show('ready_reply_with_actions');
    await click('Edit');
    expect(group().exists()).toBe(true);
    wrapper.unmount();

    store.commit('select', otherChatId);
    await show('ready_reply');
    await click('Edit');
    expect(input().exists()).toBe(true);
    expect(group().exists()).toBe(false);
  });

  it('takes three presses, sends the change, and asks what was wrong', async () => {
    await show('ready_reply');
    await click('Edit');
    expect(input().element.value).toBe(fixture('ready_reply').suggestion.text);
    expect(document.activeElement).toBe(input().element);
    await settled();
    await input().setValue('A haircut is MVR 150.');
    reading('none');
    await click('Send');
    expect(labels()).toEqual(['Cancel', 'Sending…']);
    expect(input().element.readOnly).toBe(true);
    await pass(2000);

    expect(presses('send')).toEqual([
      [chatId, 41, 'send', { text: 'A haircut is MVR 150.' }],
    ]);
    expect(card().text()).toContain('Sent. What was wrong? (optional)');
  });

  it('asks nothing when the edit changed nothing', async () => {
    await show('ready_reply');
    await click('Edit');
    await settled();
    reading('none');
    await click('Send');
    await pass(2000);
    expect(presses('send')).toEqual([[chatId, 41, 'send', {}]]);
    expect(view()).toBe('none');
  });

  it('has the actions as checkboxes, and an unticked one takes its sentence along', async () => {
    await show('ready_reply_handover');
    await click('Edit');
    await settled();
    expect(input().element.value).toBe('Sorry about that, Mary.');
    expect(card().text()).toContain("Adds: I'm passing you to our team.");
    expect(card().text()).not.toContain('Send will also');

    await wrapper.find('input[type="checkbox"]').setValue(false);
    expect(card().text()).toContain('Hand this to the team');
    expect(card().text()).not.toContain('Adds:');
    reading('none');
    await click('Send');
    await pass(2000);
    expect(presses('send')).toEqual([
      [chatId, 41, 'send', { actions: [{ kind: 'handover', picked: false }] }],
    ]);
    expect(card().text()).toContain('What was wrong?');
  });

  it('sends no empty message', async () => {
    await show('ready_reply');
    await click('Edit');
    await settled();
    await input().setValue('   ');
    expect(button('Send').attributes('aria-disabled')).toBe('true');
    await click('Send');
    expect(comvorSuggestions.press).not.toHaveBeenCalled();
  });

  it('keeps the photo and the buttons in view', async () => {
    await show('ready_reply_with_photo_and_buttons');
    await click('Edit');
    expect(wrapper.find('img').exists()).toBe(true);
    expect(card().text()).toContain('Cot and mattress');
  });

  it('goes back on Cancel, with the focus on Edit', async () => {
    await show('ready_reply');
    await click('Edit');
    await settled();
    await input().setValue('x');
    await click('Cancel');
    expect(view()).toBe('card');
    expect(document.activeElement).toBe(button('Edit').element);
  });
});

describe('typed text is never lost', () => {
  const type = async (text = 'My own words') => {
    await show('ready_reply');
    await click('Edit');
    await settled();
    await input().setValue(text);
  };

  it('stays when the customer writes, without a Send, in the same text box', async () => {
    await type();
    const element = input().element;
    reading('writing');
    newMessage(chatId);
    await settled();

    expect(input().element).toBe(element);
    expect(document.activeElement).toBe(element);
    expect(element.value).toBe('My own words');
    expect(card().text()).toContain('The customer wrote again.');
    expect(labels()).toEqual(['See new suggestion']);
  });

  it('moves to the reply box with See new suggestion', async () => {
    await type();
    reading('ready_order_summary_after_refusal');
    newMessage(chatId);
    await settled();
    await click('See new suggestion');

    expect(replyBox).toHaveBeenCalledWith('My own words');
    await settled();
    expect(view()).toBe('card');
    expect(card().text()).toContain('MVR 380');
    await pass(5000);
    expect(view()).toBe('card');
  });

  it('offers the next suggestion also while a colleague sends that one', async () => {
    await type();
    reading('sending', data => {
      data.suggestion.id = 42;
    });
    newMessage(chatId);
    await settled();
    expect(labels()).toEqual(['See new suggestion']);
  });

  it('comes back when the reply box did not take it', async () => {
    emitter.off(BUS_EVENTS.INSERT_INTO_NORMAL_EDITOR, replyBox);
    await type();
    reading('writing');
    newMessage(chatId);
    await settled();
    await click('See new suggestion');
    await pass(2000);
    expect(input().element.value).toBe('My own words');
  });

  it('goes to the Reply side when the reply box is on Private note', async () => {
    await type();
    reading('writing');
    newMessage(chatId);
    await settled();
    store.dispatch('draftMessages/setReplyEditorMode', { mode: 'NOTE' });
    await click('See new suggestion');
    expect(replyBox).not.toHaveBeenCalled();
    expect(store.getters['draftMessages/get'](draftKey())).toBe('My own words');
  });

  it.each([
    ['notice_customer_wrote_again', 'The customer wrote again.', 'See new'],
    ['notice_already_answered', 'A colleague already answered', 'Move to'],
    ['notice_window_closed', '24 hours', 'Move to'],
    ['notice_update_app', 'needs a newer version', 'Move to'],
  ])('stays after a send refused with %s', async (name, text, label) => {
    await type();
    comvorSuggestions.press.mockRejectedValue(failure(409, fixture(name)));
    await click('Send');
    expect(input().element.value).toBe('My own words');
    expect(card().text()).toContain(text);
    expect(labels()).toHaveLength(1);
    expect(labels()[0]).toContain(label);
  });

  it('stays after a send refused later', async () => {
    await type();
    reading('notice_action_failed');
    await click('Send');
    await pass(2000);
    expect(input().element.value).toBe('My own words');
    expect(labels()).toEqual(['Move to reply box']);
    await settled();
    await click('Move to reply box');
    await settled();
    expect(replyBox).toHaveBeenCalledWith('My own words');
  });

  it('stays after a failed send, and can be sent when it never arrived', async () => {
    await type();
    comvorSuggestions.press.mockRejectedValueOnce(new Error('Network Error'));
    await click('Send');
    expect(input().element.value).toBe('My own words');
    expect(labels()).toEqual(['Move to reply box', 'Try again']);

    await click('Try again');
    await settled();
    expect(input().element.value).toBe('My own words');
    expect(labels()).toEqual(['Cancel', 'Send']);
    await click('Send');
    expect(presses('send')).toHaveLength(2);
  });

  it('says so when nobody can tell if it was sent', async () => {
    await type();
    comvorSuggestions.press.mockRejectedValueOnce(new Error('Network Error'));
    reading('none');
    await click('Send');
    await click('Try again');
    expect(input().element.value).toBe('My own words');
    expect(card().text()).toContain("We can't tell if this was sent.");
    expect(news()).not.toContain('Sent.');
  });

  it('stays while the state cannot be read', async () => {
    await type();
    comvorSuggestions.read.mockRejectedValue(failure(503));
    newMessage(chatId);
    await pass(6000);
    expect(input().element.value).toBe('My own words');
    expect(labels()).toEqual(['Try again']);
  });
});

describe('polling', () => {
  it('does not hold the button again for an answer that changed nothing', async () => {
    await show('ready_reply');
    store.commit('chat', { id: chatId, updated_at: 3 });
    await pass(1000);
    expect(reads()).toBe(2);
    await click('Send');
    expect(presses('send')).toHaveLength(1);
  });

  it('asks every two seconds, and stops after two and a half minutes', async () => {
    reading('writing');
    await mountCard();
    await pass(10000);
    expect(reads()).toBe(6);
    await pass(138000);
    expect(view()).toBe('writing');
    await pass(12000);
    const total = reads();
    expect(total).toBe(76);
    expect(view()).toBe('none');
    await pass(600000);
    expect(reads()).toBe(total);
  });

  it('offers Try again when a press takes longer than that', async () => {
    await show('ready_reply');
    reading('sending');
    await click('Send');
    await pass(95000);
    expect(labels()).toEqual(['Try again']);

    reading('none');
    await click('Try again');
    expect(news()).toBe('Sent.');
  });

  it('follows a slow press again after Try again', async () => {
    await show('ready_reply');
    reading('sending');
    await click('Send');
    await pass(95000);
    await click('Try again');
    expect(labels()).toContain('Sending…');
    await pass(80000);
    expect(labels()).toContain('Sending…');
    reading('none');
    await pass(2000);
    expect(news()).toBe('Sent.');
  });

  it('does not say Sent when Try again comes much later', async () => {
    await show('ready_reply');
    reading('sending');
    await click('Send');
    await pass(95000);
    const total = reads();
    await pass(600000);
    expect(reads()).toBe(total);

    reading('none');
    await click('Try again');
    expect(card().text()).toContain("We can't tell if this was sent.");
    expect(news()).toContain("We can't tell if this was sent.");
  });

  it('starts again with a new message', async () => {
    reading('writing');
    await mountCard();
    await pass(160000);
    const total = reads();
    expect(view()).toBe('none');
    newMessage(chatId);
    await pass(10000);
    expect(view()).toBe('writing');
    expect(reads()).toBe(total + 6);
  });

  it('stops in a hidden tab, and asks at once when it is back', async () => {
    reading('writing');
    await mountCard();
    await setTab('hidden');
    const total = reads();
    newMessage(chatId);
    await pass(30000);
    expect(reads()).toBe(total);
    await setTab('visible');
    expect(reads()).toBe(total + 1);
    await pass(2000);
    expect(reads()).toBe(total + 2);
  });

  it('keeps polling this chat when a slow send of another one ends', async () => {
    const slow = later();
    comvorSuggestions.press.mockReturnValue(slow.wait);
    await show('ready_reply');
    await click('Send');
    reading('writing');
    store.commit('select', otherChatId);
    await pass(1000);
    slow.resolve({ data: { state: 'sending' } });
    await pass(0);
    const readsHere = () =>
      comvorSuggestions.read.mock.calls.filter(([id]) => id === otherChatId)
        .length;
    const total = readsHere();
    await pass(10000);
    expect(readsHere()).toBe(total + 5);
  });

  it('stops for another chat, and when the card is gone', async () => {
    reading('writing');
    await mountCard();
    reading('none');
    store.commit('select', otherChatId);
    await pass(10000);
    expect(
      comvorSuggestions.read.mock.calls.filter(([id]) => id === chatId)
    ).toHaveLength(1);

    reading('writing');
    store.commit('select', chatId);
    await pass(2000);
    wrapper.unmount();
    const total = reads();
    await pass(30000);
    expect(reads()).toBe(total);
  });

  it('does not poll what does not ask for it', async () => {
    await show('ready_reply');
    await pass(60000);
    expect(reads()).toBe(1);
  });

  it('asks again for a new message and a changed chat, not for a message on its way', async () => {
    await show('ready_reply');
    newMessage(chatId, OUTGOING, 'temporary-id');
    await flushPromises();
    expect(reads()).toBe(1);
    newMessage(chatId);
    await flushPromises();
    expect(reads()).toBe(2);
    store.commit('chat', { id: chatId, updated_at: 2 });
    await pass(1000);
    expect(reads()).toBe(3);
  });

  it('asks once more after an answer that was asked for too early', async () => {
    await show('ready_reply');
    const slow = later();
    comvorSuggestions.read.mockReturnValueOnce(slow.wait);
    newMessage(chatId);
    await flushPromises();
    newMessage(chatId);
    await flushPromises();
    expect(reads()).toBe(2);
    reading('writing');
    slow.resolve(answer('ready_reply'));
    await flushPromises();
    expect(reads()).toBe(3);
    expect(view()).toBe('writing');
  });

  it('ignores an answer that was asked for before a press', async () => {
    await show('ready_reply');
    const slow = later();
    comvorSuggestions.read.mockReturnValueOnce(slow.wait);
    newMessage(chatId);
    await flushPromises();
    reading('none');
    await click('Dismiss');
    slow.resolve(answer('ready_reply'));
    await settled();
    expect(card().text()).toContain('Dismissed.');
  });
});

describe('a suggestion that may still come late', () => {
  const late = data => {
    data.poll_after_ms = 10000;
  };

  it('is asked for every ten seconds, for as long as the api says so', async () => {
    reading('none', late);
    await mountCard();
    await pass(9 * 60 * 1000);
    expect(reads()).toBe(55);
    expect(view()).toBe('none');
    expect(wrapper.text()).toBe('');

    reading('ready_reply');
    await pass(10000);
    expect(view()).toBe('card');
    await pass(60000);
    expect(reads()).toBe(56);
  });

  it('follows on writing, and stops when the api says 0', async () => {
    reading('writing');
    await mountCard();
    await pass(120000);
    reading('none', late);
    await pass(62000);
    expect(view()).toBe('none');
    const total = reads();
    reading('none');
    await pass(10000);
    expect(reads()).toBe(total + 1);
    await pass(600000);
    expect(reads()).toBe(total + 1);
  });

  it('is not asked for in a hidden tab or a closed chat', async () => {
    reading('none', late);
    await mountCard();
    await setTab('hidden');
    await pass(60000);
    expect(reads()).toBe(1);
    await setTab('visible');
    expect(reads()).toBe(2);
    store.commit('chat', { id: chatId, status: 'resolved' });
    await pass(60000);
    expect(reads()).toBe(2);
  });

  it('is still asked for after a failed read, but not for ever', async () => {
    reading('none', late);
    await mountCard();
    comvorSuggestions.read.mockRejectedValue(failure(503));
    await pass(30000);
    expect(reads()).toBe(4);
    expect(view()).toBe('none');
    await pass(10 * 60 * 1000);
    const total = reads();
    await pass(10 * 60 * 1000);
    expect(reads()).toBe(total);
  });

  it('is not promised beside typed text', async () => {
    await show('ready_reply');
    await click('Edit');
    await settled();
    await input().setValue('My own words');
    reading('none', late);
    newMessage(chatId);
    await settled();
    expect(card().text()).toContain('The customer wrote again.');
    expect(labels()).toEqual(['Move to reply box']);
  });
});

describe('when comvor-api does not answer', () => {
  it.each([401, 403, 404, 429])(
    'shows nothing on a first %s, and does not keep asking',
    async status => {
      comvorSuggestions.read.mockRejectedValue(failure(status, {}));
      await mountCard();
      newMessage(chatId);
      newMessage(chatId);
      store.commit('select', otherChatId);
      await pass(30000);
      expect(reads()).toBe(1);
      expect(wrapper.text()).toBe('');
      expect(view()).toBe('none');
    }
  );

  it('asks again later, so an account that gets suggestions needs no refresh', async () => {
    comvorSuggestions.read.mockRejectedValue(failure(404, {}));
    await mountCard();
    await pass(5 * 60 * 1000);
    reading('ready_reply');
    newMessage(chatId);
    await settled();
    expect(view()).toBe('card');
  });

  it('tries twice more after a new message, then offers Try again', async () => {
    await show('ready_reply');
    comvorSuggestions.read.mockRejectedValue(failure(503));
    newMessage(chatId);
    await pass(5900);
    expect(view()).toBe('card');
    expect(reads()).toBe(3);
    await pass(100);
    expect(labels()).toEqual(['Try again']);
    const total = reads();
    expect(total).toBe(4);
    await pass(60000);
    expect(reads()).toBe(total);

    reading('ready_reply');
    await click('Try again');
    expect(view()).toBe('card');
  });

  it('tries once more after another change of the chat', async () => {
    await show('ready_reply');
    comvorSuggestions.read.mockRejectedValue(failure(503));
    store.commit('chat', { id: chatId, updated_at: 2 });
    await pass(4000);
    expect(reads()).toBe(3);
    expect(labels()).toEqual(['Try again']);
  });

  it('tries again for a new message, also when no card shows', async () => {
    await show('none');
    comvorSuggestions.read.mockRejectedValue(failure(503));
    newMessage(chatId);
    await pass(3000);
    expect(reads()).toBe(3);
    reading('ready_reply');
    await pass(3000);
    expect(view()).toBe('card');

    await settled();
    reading('none');
    await click('Dismiss');
    await pass(31000);
    const total = reads();
    comvorSuggestions.read.mockRejectedValue(failure(503));
    newMessage(chatId);
    await pass(60000);
    expect(reads()).toBe(total + 3);
    expect(view()).toBe('none');
  });

  it('starts counting its tries again with every new message', async () => {
    await show('none');
    comvorSuggestions.read.mockRejectedValue(failure(503));
    newMessage(chatId);
    await pass(1000);
    newMessage(chatId);
    await pass(3000);
    expect(reads()).toBe(4);
    reading('ready_reply');
    await pass(3000);
    expect(view()).toBe('card');
  });

  it('is quiet again after a failed read that worked the second time', async () => {
    await show('ready_reply');
    comvorSuggestions.read.mockRejectedValueOnce(failure(503));
    store.commit('chat', { id: chatId, updated_at: 2 });
    await pass(4000);
    expect(reads()).toBe(3);
    await pass(60000);
    expect(reads()).toBe(3);
    expect(view()).toBe('card');

    // The next failure has its own second try, however much later.
    await pass(150000);
    comvorSuggestions.read.mockRejectedValueOnce(failure(503));
    store.commit('chat', { id: chatId, updated_at: 3 });
    await pass(4000);
    expect(reads()).toBe(5);
  });

  it('does not count an old failure against a new message', async () => {
    await show('ready_reply');
    const [last] = store.state.chats[chatId].messages;
    comvorSuggestions.read.mockRejectedValueOnce(failure(503));
    store.commit('chat', { id: chatId, updated_at: 2 });
    await pass(4000);
    reading('writing');
    store.commit('chat', { id: chatId, updated_at: 3 });
    await pass(200000);

    // Above the last one in the list, so that the last one stays the same.
    const total = reads();
    comvorSuggestions.read.mockRejectedValue(failure(503));
    store.commit('chat', {
      id: chatId,
      messages: [message(INCOMING, last.id + 1), last],
    });
    await pass(6000);
    expect(reads()).toBe(total + 3);
    expect(labels()).toEqual(['Try again']);
  });

  it('does not insist when nothing shows and nobody wrote', async () => {
    await show('none');
    comvorSuggestions.read.mockRejectedValue(failure(503));
    store.commit('chat', { id: chatId, updated_at: 9 });
    await pass(60000);
    expect(reads()).toBe(2);
    expect(view()).toBe('none');
  });

  it('leaves only the chat alone that has nothing, once the account had an answer', async () => {
    await show('none');
    comvorSuggestions.read.mockRejectedValue(failure(404, {}));
    store.commit('select', otherChatId);
    await settled();
    expect(reads()).toBe(2);
    newMessage(otherChatId);
    await settled();
    expect(reads()).toBe(2);

    reading('ready_reply');
    store.commit('select', chatId);
    await settled();
    expect(view()).toBe('card');
    store.commit('select', otherChatId);
    await settled();
    expect(reads()).toBe(3);
    expect(view()).toBe('none');

    await pass(5 * 60 * 1000);
    newMessage(otherChatId);
    await settled();
    expect(view()).toBe('card');
  });

  it('goes away when suggestions are switched off', async () => {
    await show('ready_reply');
    comvorSuggestions.read.mockRejectedValue(failure(404, {}));
    newMessage(chatId);
    await settled();
    expect(view()).toBe('none');
  });
});

describe('after a press: what was wrong, and the note', () => {
  const sendEdited = async (name = 'ready_reply') => {
    await show(name);
    await click('Edit');
    await settled();
    await input().setValue('A haircut is MVR 150. It takes about 30 minutes.');
    reading('none');
    await click('Send');
    await pass(2000);
    await settled();
  };
  const reasonAnswer = name =>
    comvorSuggestions.press.mockResolvedValue({ data: fixture(name) });

  it('keeps the question across a refetch, sends the reason once and goes', async () => {
    await show('ready_reply');
    reading('none');
    await click('Dismiss');
    expect(card().text()).toContain('Dismissed. What was wrong? (optional)');
    expect(labels()).toEqual([
      'Wrong fact',
      'Wrong action',
      'Missing info',
      'Tone',
      'Other',
    ]);
    store.commit('chat', { id: chatId, updated_at: 5 });
    await settled();
    expect(card().text()).toContain('Dismissed.');

    reasonAnswer('reason_no_note');
    await click('Tone');
    await click('Other');
    expect(presses('reason')).toEqual([
      [chatId, 41, 'reason', { reason: 'tone' }],
    ]);
    expect(button('Tone').attributes('aria-pressed')).toBe('true');
    await settled();
    expect(view()).toBe('none');
  });

  it('gives way to a new suggestion, and goes by itself after 30 seconds', async () => {
    await show('ready_reply');
    reading('none');
    await click('Dismiss');
    await pass(31000);
    expect(view()).toBe('none');
    wrapper.unmount();

    await show('ready_reply');
    reading('none');
    await click('Dismiss');
    reading('ready_reply_close', data => {
      data.suggestion.id = 50;
    });
    newMessage(chatId);
    await settled();
    expect(labels()).toEqual(['Dismiss', 'Edit', 'Send']);
  });

  it('can be answered again when the reason did not arrive', async () => {
    await sendEdited();
    comvorSuggestions.press.mockRejectedValueOnce(failure(503));
    await click('Tone');
    expect(button('Tone').attributes('aria-pressed')).toBe('false');
    reasonAnswer('reason_no_note');
    await click('Tone');
    expect(presses('reason')).toHaveLength(2);
  });

  it('offers the note, prefilled, and saves it only on Save note', async () => {
    await sendEdited();
    reasonAnswer('reason_note_draft');
    await click('Missing info');
    expect(card().text()).toContain('Save this answer for next time?');
    expect(presses('note')).toHaveLength(0);
    await settled();
    await click('Review and save');

    const { title, content } = fixture('reason_note_draft').note_draft;
    expect(wrapper.find('input').element.value).toBe(title);
    expect(wrapper.find('textarea').element.value).toBe(content);
    expect(card().text()).toContain(
      'Comvor will use this note for every customer.'
    );
    await wrapper.find('input').setValue('Haircut');
    await settled();
    button('Save note').element.click();
    button('Save note').element.click();
    await flushPromises();
    expect(presses('note')).toEqual([
      [chatId, 41, 'note', { title: 'Haircut', content }],
    ]);
    expect(card().text()).toContain('Note saved.');
    await pass(3000);
    expect(view()).toBe('none');
  });

  it('saved after Cancel, leaves the next question alone', async () => {
    await sendEdited();
    reasonAnswer('reason_note_draft');
    await click('Missing info');
    await settled();
    await click('Review and save');
    await settled();
    const slow = later();
    comvorSuggestions.press.mockReturnValueOnce(slow.wait);
    await click('Save note');
    await click('Cancel');
    reading('ready_reply', data => {
      data.suggestion.id = 42;
    });
    newMessage(chatId);
    await settled();
    reading('none');
    comvorSuggestions.press.mockResolvedValue({});
    await click('Dismiss');
    expect(card().text()).toContain('Dismissed. What was wrong?');

    slow.resolve({});
    await pass(4000);
    expect(card().text()).toContain('Dismissed. What was wrong?');
  });

  it('never offers the note to a person who may not save notes', async () => {
    await sendEdited('ready_reply_close');
    reasonAnswer('reason_note_draft');
    await click('Missing info');
    await settled();
    expect(view()).toBe('none');
  });

  it('keeps the note while a new suggestion waits, and when it does not fit', async () => {
    await sendEdited();
    reasonAnswer('reason_note_draft');
    await click('Missing info');
    await settled();
    await click('Review and save');
    await wrapper.find('textarea').setValue('Long note');
    reading('ready_reply_close');
    newMessage(chatId);
    await settled();
    expect(wrapper.find('textarea').element.value).toBe('Long note');

    comvorSuggestions.press.mockRejectedValue(
      failure(422, { error: 'cards_limit' })
    );
    await click('Save note');
    expect(card().text()).toContain("This note doesn't fit.");
    expect(wrapper.find('textarea').element.value).toBe('Long note');
    await settled();
    await click('Cancel');
    expect(labels()).toEqual(['Dismiss', 'Edit', 'Send']);
  });

  describe('when the note does not fit', () => {
    const openForm = async () => {
      await sendEdited();
      reasonAnswer('reason_note_draft');
      await click('Missing info');
      await settled();
      await click('Review and save');
      await settled();
    };
    const refuse = status =>
      comvorSuggestions.press.mockRejectedValue(failure(status, {}));

    it('brings the answer into view, with the cursor at its end', async () => {
      await openForm();
      refuse(422);
      const answerField = wrapper.find('textarea').element;
      const scroller = answerField.closest('.overflow-y-auto');
      vi.spyOn(scroller, 'scrollHeight', 'get').mockReturnValue(300);
      expect(document.activeElement).toBe(wrapper.find('input').element);

      await click('Save note');
      expect(document.activeElement).toBe(answerField);
      expect(answerField.selectionStart).toBe(answerField.value.length);
      expect(scroller.scrollTop).toBe(300);
      const error = answerField.getAttribute('aria-describedby');
      expect(document.getElementById(error).textContent).toContain(
        "This note doesn't fit."
      );
    });

    it('leaves the focus alone for another error', async () => {
      await openForm();
      refuse(500);
      await click('Save note');
      expect(card().text()).toContain('The note was not saved. Try again.');
      expect(document.activeElement).toBe(wrapper.find('input').element);
    });

    it('does not take the focus from the reply box, or in another chat', async () => {
      await openForm();
      const other = document.createElement('textarea');
      document.body.append(other);
      const slow = later();
      comvorSuggestions.press.mockReturnValue(slow.wait);
      await click('Save note');
      other.focus();
      slow.reject(failure(422, {}));
      await flushPromises();
      expect(card().text()).toContain("This note doesn't fit.");
      expect(document.activeElement).toBe(other);
      other.remove();

      await settled();
      const slower = later();
      comvorSuggestions.press.mockReturnValue(slower.wait);
      await click('Save note');
      reading('ready_reply');
      store.commit('select', otherChatId);
      await settled();
      await click('Edit');
      await settled();
      input().element.setSelectionRange(0, 0);
      slower.reject(failure(422, {}));
      await flushPromises();
      expect(input().element.selectionStart).toBe(0);
    });
  });
});

// The shared Button draws a hover colour. A touch screen would keep it on the
// spot that was tapped last, where another button may be by now.
describe('hover colours on a touch screen', () => {
  const unguarded = () =>
    wrapper
      .findAll('button')
      .filter(item => {
        const classes = item.classes();
        return (
          classes.some(name => name.startsWith('hover:')) &&
          !classes.some(name => name.startsWith('[@media(hover:none)]:'))
        );
      })
      .map(item => item.text() || item.attributes('aria-label'));
  const expectGuarded = name => {
    expect(view()).toBe(name);
    expect(wrapper.findAll('button').length).toBeGreaterThan(0);
    expect(unguarded()).toEqual([]);
  };

  it('are taken back on every button and chip', async () => {
    vi.spyOn(Element.prototype, 'scrollHeight', 'get').mockReturnValue(90);
    await show('ready_reply_long', data => {
      data.can_save_note = true;
    });
    expect(labels()).toContain('Show all');
    expectGuarded('card');

    await click('Edit');
    await settled();
    expectGuarded('edit');
    await input().setValue('Changed');
    reading('none');
    await click('Send');
    await pass(2000);
    await settled();
    expectGuarded('reason');

    const isSaved = later();
    comvorSuggestions.press.mockReturnValue(isSaved.wait);
    await click('Tone');
    expect(button('Tone').attributes('aria-pressed')).toBe('true');
    expectGuarded('reason');
    isSaved.resolve({ data: fixture('reason_note_draft') });
    await settled();
    expectGuarded('offer');
    await click('Review and save');
    expectGuarded('form');
  });

  it.each([
    ['ready_order_long', 'card'],
    ['notice_no_answer', 'notice'],
    ['notice_price_changed', 'notice'],
  ])('are taken back in %s', async (name, shown) => {
    await show(name);
    expectGuarded(shown);
  });

  it('are taken back on the buttons that follow a lost suggestion', async () => {
    await show('ready_reply');
    await click('Edit');
    await settled();
    reading('writing');
    newMessage(chatId);
    await settled();
    expect(labels()).toEqual(['See new suggestion']);
    expectGuarded('edit');
  });
});

describe('notices', () => {
  it('hides a notice on this device, for that suggestion only, and calls nothing', async () => {
    await show('notice_no_answer');
    await click('Dismiss');
    expect(view()).toBe('none');
    wrapper.unmount();
    await show('notice_no_answer');
    expect(view()).toBe('none');
    wrapper.unmount();
    await show('notice_no_answer', data => {
      data.notice.suggestion_id = 42;
    });
    expect(view()).toBe('notice');
    expect(comvorSuggestions.press).not.toHaveBeenCalled();
  });

  it('still gets the new suggestion after its notice was hidden', async () => {
    await show('notice_price_changed');
    await click('Dismiss');
    reading('ready_order_summary_after_refusal');
    await pass(3000);
    expect(view()).toBe('card');
    expect(card().text()).not.toContain('No order was placed');
  });
});

// The browser shows a message before comvor-api has it.
describe('when the customer writes', () => {
  const isHeld = () => button('Send').attributes('aria-disabled') === 'true';

  it.each(['the card', 'Edit'])(
    'holds Send in %s until the read after it is answered',
    async where => {
      await show('ready_reply');
      if (where === 'Edit') await click('Edit');
      await settled();
      expect(isHeld()).toBe(false);

      const slow = later();
      comvorSuggestions.read.mockReturnValueOnce(slow.wait);
      newMessage(chatId);
      await flushPromises();
      expect(reads()).toBe(2);
      expect(isHeld()).toBe(true);
      await pass(10000);
      await click('Send');
      expect(comvorSuggestions.press).not.toHaveBeenCalled();

      slow.resolve(answer('ready_reply'));
      await flushPromises();
      expect(isHeld()).toBe(false);
      await click('Send');
      expect(presses('send')).toHaveLength(1);
    }
  );

  it('does not take the answer to an earlier read for that', async () => {
    await show('ready_reply');
    const first = later();
    const second = later();
    comvorSuggestions.read
      .mockReturnValueOnce(first.wait)
      .mockReturnValueOnce(second.wait);
    store.commit('chat', { id: chatId, updated_at: 2 });
    await pass(1000);
    newMessage(chatId);
    first.resolve(answer('ready_reply'));
    await settled();
    expect(reads()).toBe(3);
    expect(isHeld()).toBe(true);
    second.resolve(answer('ready_reply'));
    await flushPromises();
    expect(isHeld()).toBe(false);
  });

  it('still holds Send when that read fails', async () => {
    await show('ready_reply');
    comvorSuggestions.read.mockRejectedValue(failure(503));
    newMessage(chatId);
    await pass(4000);
    expect(isHeld()).toBe(true);
    await click('Send');
    expect(comvorSuggestions.press).not.toHaveBeenCalled();
  });

  it('holds nothing for a private message, which the api does not get', async () => {
    await show('ready_reply');
    comvorSuggestions.read.mockReturnValue(later().wait);
    const { messages } = store.state.chats[chatId];
    store.commit('chat', {
      id: chatId,
      messages: [...messages, { ...message(), private: true }],
    });
    await flushPromises();
    expect(isHeld()).toBe(false);
  });

  it('holds nothing for a message of a colleague', async () => {
    await show('ready_reply');
    comvorSuggestions.read.mockReturnValue(later().wait);
    newMessage(chatId, OUTGOING);
    await flushPromises();
    expect(reads()).toBe(2);
    expect(isHeld()).toBe(false);
  });

  it('goes by the id of a message, not by its place in the chat', async () => {
    await show('ready_reply');
    const [last] = store.state.chats[chatId].messages;
    comvorSuggestions.read.mockReturnValue(later().wait);
    store.commit('chat', {
      id: chatId,
      messages: [message(INCOMING, last.id + 1), last],
    });
    await flushPromises();
    expect(reads()).toBe(2);
    expect(isHeld()).toBe(true);
  });

  it('takes no older message for a new one when the chat has loaded', async () => {
    const [last] = store.state.chats[chatId].messages;
    const sent = { ...last, message_type: OUTGOING };
    store.commit('chat', { id: chatId, messages: [sent] });
    await show('ready_reply');
    store.commit('chat', {
      id: chatId,
      messages: [message(INCOMING, last.id - 1), sent],
    });
    await flushPromises();
    expect(isHeld()).toBe(false);
    expect(reads()).toBe(1);
  });

  it.each([
    ['send', failure(409, fixture('notice_mode_changed'))],
    ['send', new Error('Network Error')],
    ['dismiss', failure(409, fixture('notice_mode_changed'))],
    ['dismiss', failure(503)],
  ])('reads after a %s that it met on its way', async (action, error) => {
    const slow = later();
    comvorSuggestions.press.mockReturnValue(slow.wait);
    await show('ready_reply');
    await click(action === 'send' ? 'Send' : 'Dismiss');
    reading('writing');
    newMessage(chatId);
    await settled();
    expect(reads()).toBe(1);
    slow.reject(error);
    await flushPromises();
    expect(reads()).toBe(2);
  });

  describe('while the list of messages is above the card', () => {
    let around;
    let panel;
    const showBelowList = async name => {
      around = document.createElement('div');
      around.className = 'conversation-details-wrap';
      around.innerHTML = '<div class="conversation-panel"></div>';
      document.body.append(around);
      [panel] = around.children;
      vi.spyOn(panel, 'scrollHeight', 'get').mockReturnValue(900);
      await show(name);
      around.append(wrapper.element);
      comvorSuggestions.read.mockReturnValue(later().wait);
    };
    afterEach(() => around.remove());

    it('keeps the new message in view', async () => {
      await showBelowList('ready_order');
      expect(panel.scrollTop).toBe(0);
      newMessage(chatId);
      await pass(100);
      expect(panel.scrollTop).toBe(900);
    });

    it('leaves the list alone when no card shows', async () => {
      await showBelowList('none');
      newMessage(chatId);
      await pass(100);
      expect(panel.scrollTop).toBe(0);
    });

    it('leaves the list of another chat alone', async () => {
      await showBelowList('ready_order');
      reading('ready_order');
      store.commit('select', otherChatId);
      await pass(100);
      expect(view()).toBe('card');
      expect(panel.scrollTop).toBe(0);
    });
  });

  it('waits as always after a send that was accepted meanwhile', async () => {
    const slow = later();
    comvorSuggestions.press.mockReturnValue(slow.wait);
    await show('ready_reply');
    await click('Send');
    newMessage(chatId);
    slow.resolve({ data: { state: 'sending' } });
    await pass(1900);
    expect(reads()).toBe(1);
    await pass(100);
    expect(reads()).toBe(2);
  });

  it('reads once, or twice when the chat changes separately', async () => {
    await show('none');
    const { messages } = store.state.chats[chatId];
    store.commit('chat', {
      id: chatId,
      messages: [...messages, message()],
      updated_at: 2,
    });
    await pass(5000);
    expect(reads()).toBe(2);

    store.commit('chat', { id: chatId, updated_at: 3 });
    await pass(100);
    newMessage(chatId);
    await pass(100);
    store.commit('chat', { id: chatId, updated_at: 4 });
    await pass(300);
    store.commit('chat', { id: chatId, updated_at: 5 });
    await pass(5000);
    expect(reads()).toBe(4);

    // Later changes do not put the read off.
    store.commit('chat', { id: chatId, updated_at: 7 });
    await pass(600);
    store.commit('chat', { id: chatId, updated_at: 8 });
    await pass(400);
    expect(reads()).toBe(5);

    // The read for the message already had the change before it.
    store.commit('chat', { id: chatId, updated_at: 6 });
    await pass(100);
    newMessage(chatId);
    await pass(5000);
    expect(reads()).toBe(6);
  });
});

describe('a press nobody can tell about', () => {
  const UNSURE = "We can't tell if this was sent. Check the chat first.";
  const loseSend = async (name, label) => {
    comvorSuggestions.press.mockRejectedValueOnce(new Error('Network Error'));
    await show(name);
    await click(label);
  };

  it.each([
    ['ready_reply', 'Send'],
    ['ready_order', 'Send and place order'],
  ])('says so for %s, until the line is dismissed', async (name, label) => {
    await loseSend(name, label);
    expect(news()).toContain("Couldn't reach Comvor.");
    reading('none');
    await click('Try again');
    expect(card().text()).toBe(`${UNSURE}Dismiss`);
    expect(news()).toBe(UNSURE);

    store.commit('select', otherChatId);
    await settled();
    expect(view()).toBe('none');
    store.commit('select', chatId);
    await settled();
    expect(card().text()).toContain(UNSURE);
    await click('Dismiss');
    expect(view()).toBe('none');
    expect(comvorSuggestions.press).toHaveBeenCalledTimes(1);
  });

  it('says so when suggestions are gone, or the answer is not understood', async () => {
    await show('ready_order');
    comvorSuggestions.read.mockRejectedValue(failure(404, {}));
    await click('Send and place order');
    await pass(2000);
    expect(card().text()).toContain(UNSURE);
    wrapper.unmount();

    store.commit('select', otherChatId);
    await show('ready_reply');
    reading('unknown_state');
    await click('Send');
    await pass(2000);
    expect(card().text()).toContain(UNSURE);
    expect(news()).toBe(UNSURE);
    await settled();
    await click('Dismiss');
    expect(card().text()).toContain('needs a newer version');
  });

  it('says so when an answer about the press itself is not understood', async () => {
    await show('ready_reply');
    reading('unknown_kind', data => {
      data.suggestion.id = 41;
    });
    await click('Send');
    await pass(2000);
    expect(card().text()).toContain(UNSURE);
  });

  it('knows the refusal in an answer it does not understand', async () => {
    await show('ready_reply');
    reading('unknown_notice_code', data => {
      data.notice.suggestion_id = 41;
    });
    await click('Send');
    await pass(2000);
    expect(card().text()).toContain('needs a newer version');
    expect(card().text()).not.toContain(UNSURE);
  });

  // Longer than the 90 seconds for which it is followed.
  it.each([
    ['is told', false],
    ['is not told', true],
  ])('when it %s in another chat, is unsure: %s', async (_, isUnsure) => {
    await show('ready_reply');
    await click('Edit');
    await settled();
    await input().setValue('My own words');
    await click('Send');
    if (isUnsure) comvorSuggestions.read.mockRejectedValue(failure(503));
    else reading('none');
    store.commit('select', otherChatId);
    await pass(100000);
    reading('none');
    store.commit('select', chatId);
    await settled();

    expect(input().exists()).toBe(isUnsure);
    expect(card().text()).toContain(
      isUnsure ? UNSURE : 'Sent. What was wrong?'
    );
    if (!isUnsure) return;
    expect(input().element.value).toBe('My own words');
    expect(news()).toBe(UNSURE);
    expect(labels()).toEqual(['Move to reply box']);
  });

  it('is sent when it was followed in another chat until it was over', async () => {
    await show('ready_order');
    reading('sending_order');
    await click('Send and place order');
    await pass(60000);
    reading('none');
    store.commit('select', otherChatId);
    await pass(60000);
    store.commit('select', chatId);
    await settled();
    expect(view()).toBe('none');
    expect(news()).toBe('Sent.');
  });

  it('is sent after all when it is seen on its way', async () => {
    await loseSend('ready_reply', 'Send');
    reading('sending');
    await click('Try again');
    expect(labels()).toContain('Sending…');
    reading('none');
    await pass(2000);
    expect(view()).toBe('none');
    expect(news()).toBe('Sent.');
  });

  it('keeps a new suggestion behind the line until the person saw it', async () => {
    await loseSend('ready_order', 'Send and place order');
    reading('ready_reply', data => {
      data.suggestion.id = 42;
    });
    await click('Try again');
    expect(card().text()).toContain(UNSURE);
    expect(labels()).toEqual(['See new suggestion']);
    await settled();
    await click('See new suggestion');
    expect(labels()).toEqual(['Dismiss', 'Edit', 'Send']);
  });

  it.each([false, true])(
    'ends when the same suggestion waits again (typed: %s)',
    async isTyped => {
      comvorSuggestions.press.mockRejectedValueOnce(new Error('Network Error'));
      await show('ready_reply');
      if (isTyped) {
        await click('Edit');
        await settled();
        await input().setValue('My own words');
      }
      await click('Send');
      reading('none');
      await click('Try again');
      expect(card().text()).toContain(UNSURE);

      reading('ready_reply');
      newMessage(chatId);
      await settled();
      expect(card().text()).not.toContain(UNSURE);
      expect(labels()).toContain('Send');
      // It does not come back when that suggestion is gone.
      reading('none');
      newMessage(chatId);
      await settled();
      expect(wrapper.text()).not.toContain(UNSURE);
    }
  );

  it('is told by a later answer', async () => {
    await loseSend('ready_order', 'Send and place order');
    reading('none');
    await click('Try again');
    expect(card().text()).toContain(UNSURE);
    const { suggestion } = fixture('ready_order');
    reading('notice_price_changed', data => {
      data.notice.suggestion_id = suggestion.id;
    });
    newMessage(chatId);
    await settled();
    expect(card().text()).not.toContain(UNSURE);
    expect(card().text()).toContain('No order was placed');
  });
});

describe('a press that was turned away', () => {
  it('429 says to wait, and Try again brings the card back', async () => {
    comvorSuggestions.press.mockRejectedValue(failure(429, {}));
    await show('ready_reply');
    await click('Send');
    expect(card().text()).toBe(
      'Too many tries. Wait a moment, then try again.Try again'
    );
    expect(news()).toBe('Too many tries. Wait a moment, then try again.');
    await settled();
    await click('Try again');
    expect(labels()).toEqual(['Dismiss', 'Edit', 'Send']);
  });

  it.each([401, 403, 404, 429])(
    '%s sent nothing, so it is never "We can\'t tell"',
    async status => {
      comvorSuggestions.press.mockRejectedValue(failure(status, {}));
      await show('ready_reply');
      await click('Send');
      reading('none');
      await click('Try again');
      expect(view()).toBe('none');
      expect(news()).not.toContain('Sent.');
    }
  );

  it('400 says to reload, without Try again', async () => {
    comvorSuggestions.press.mockRejectedValue(failure(400, {}));
    await show('ready_reply');
    await click('Dismiss');
    expect(card().text()).toBe(
      'Something went wrong. Reload the page, then try again.'
    );
    expect(labels()).toEqual([]);
  });

  it('400 in Edit lets the typed text go to the reply box first', async () => {
    comvorSuggestions.press.mockRejectedValue(failure(400, {}));
    await show('ready_reply');
    await click('Edit');
    await settled();
    await input().setValue('My own words');
    await click('Send');
    expect(input().element.value).toBe('My own words');
    expect(card().text()).toContain('Something went wrong. Reload the page');
    expect(news()).toContain('Something went wrong. Reload the page');
    expect(labels()).toEqual(['Move to reply box']);
    await settled();
    await click('Move to reply box');
    expect(replyBox).toHaveBeenCalledWith('My own words');
  });

  it('429 to a read says so as well', async () => {
    await show('ready_reply');
    comvorSuggestions.read.mockRejectedValue(failure(429, {}));
    newMessage(chatId);
    await pass(6000);
    expect(card().text()).toContain('Too many tries.');
  });

  it('draws the state of a refused Dismiss', async () => {
    comvorSuggestions.press.mockRejectedValue(
      failure(409, fixture('notice_already_answered'))
    );
    await show('ready_reply');
    await click('Dismiss');
    expect(view()).toBe('notice');
    expect(card().text()).toContain('A colleague already answered this.');
    expect(card().text()).not.toContain('Dismissed.');
  });
});

describe('what a person changed stays', () => {
  const box = () => wrapper.find('input[type="checkbox"]');
  const lookAway = async () => {
    store.commit('select', otherChatId);
    await settled();
    store.commit('select', chatId);
    await settled();
  };

  it('an unticked action, also after another chat', async () => {
    await show('ready_reply_close');
    await click('Edit');
    await box().setValue(false);
    await lookAway();
    expect(view()).toBe('edit');
    expect(box().element.checked).toBe(false);
    await click('Send');
    expect(presses('send')).toEqual([
      [chatId, 41, 'send', { actions: [{ kind: 'close', picked: false }] }],
    ]);
  });

  it('an action that was off is not announced, and is sent when ticked', async () => {
    await show('ready_reply_close', data => {
      data.suggestion.actions[0].picked = false;
    });
    expect(card().text()).not.toContain('Send will also');
    await click('Edit');
    await box().setValue(true);
    await lookAway();
    expect(box().element.checked).toBe(true);
    await click('Send');
    expect(presses('send')).toEqual([
      [chatId, 41, 'send', { actions: [{ kind: 'close', picked: true }] }],
    ]);
  });

  it('typed text when suggestions are switched off', async () => {
    await show('ready_reply');
    await click('Edit');
    await settled();
    await input().setValue('My own words');
    comvorSuggestions.read.mockRejectedValue(failure(404, {}));
    newMessage(chatId);
    await settled();
    const expectKept = () => {
      expect(input().element.value).toBe('My own words');
      expect(card().text()).toContain('Your reply box still works.');
      expect(labels()).toEqual(['Move to reply box']);
    };
    expectKept();
    await lookAway();
    expectKept();
  });

  describe('on its way to the reply box', () => {
    const moveText = async (text = 'My own words:\n1 * 2') => {
      await show('ready_reply');
      await click('Edit');
      await settled();
      await input().setValue(text);
      reading('none');
      newMessage(chatId);
      await settled();
      await click('Move to reply box');
      expect(input().exists()).toBe(false);
    };
    const saveDraft = text => () => writeOwn(text);

    it('does not come back when it was sent from there at once', async () => {
      replyBox.mockImplementation(saveDraft('My own words:\n\n1 \\* 2'));
      await moveText();
      await pass(200);
      await writeOwn('');
      await pass(10000);
      expect(view()).toBe('none');
    });

    it('comes back when the reply box holds something else', async () => {
      replyBox.mockImplementation(saveDraft('Hello'));
      await moveText();
      await pass(2000);
      expect(input().element.value).toBe('My own words:\n1 * 2');
    });

    it('is not lost when another chat is opened at once', async () => {
      replyBox.mockImplementation(() => {});
      await moveText();
      store.commit('select', otherChatId);
      await pass(5000);
      store.commit('select', chatId);
      await settled();
      expect(input().element.value).toBe('My own words:\n1 * 2');
    });

    it('comes back when it is only a sign the reply box did not take', async () => {
      replyBox.mockImplementation(saveDraft('Hello'));
      await moveText('👍');
      await pass(2000);
      expect(input().element.value).toBe('👍');
    });

    it('waits until another edit is closed before it comes back', async () => {
      replyBox.mockImplementation(() => {});
      await show('ready_reply');
      await click('Edit');
      await settled();
      await input().setValue('My own words');
      reading('ready_reply', data => {
        data.suggestion.id = 42;
      });
      newMessage(chatId);
      await settled();
      await click('See new suggestion');
      await settled();
      await click('Edit');
      await input().setValue('Another edit');
      await pass(5000);
      expect(input().element.value).toBe('Another edit');
      await click('Cancel');
      await pass(2000);
      expect(input().element.value).toBe('My own words');
    });

    it('goes again when the reply box saves it late', async () => {
      replyBox.mockImplementation(() =>
        setTimeout(saveDraft('My own words: 1 * 2'), 3000)
      );
      await moveText();
      await pass(2000);
      expect(input().exists()).toBe(true);
      await pass(1000);
      expect(input().exists()).toBe(false);
    });

    it('stays when it was changed again meanwhile', async () => {
      replyBox.mockImplementation(() =>
        setTimeout(saveDraft('My own words: 1 * 2'), 3000)
      );
      await moveText();
      await pass(2000);
      await input().setValue('Better words');
      await pass(2000);
      expect(input().element.value).toBe('Better words');
    });
  });
});

describe('in every state', () => {
  it('shows the words that go with a photo', async () => {
    await show('ready_reply_with_photo_and_buttons', data => {
      const photo = data.suggestion.customer_gets.find(
        part => part.type === 'photo'
      );
      photo.caption = 'With the soft mattress';
    });
    expect(card().text()).toContain('With the soft mattress');
  });

  it('shows what the delivery costs', async () => {
    await show('ready_order');
    const row = wrapper
      .findAll('[data-testid="suggestion-order"] > div')
      .find(item => item.text().startsWith('Delivery, Hithadhoo'));
    expect(row.text()).toMatch(/MVR 30$/);
  });

  describe('lets every text of the customer or the AI choose its direction', () => {
    const MARK = 'ހ';
    const FIELDS =
      /^(text|caption|label|options|sentence|based_on|said_yes|name|variant|fulfilment|payment|title|message|content)$/;
    const mark = (value, isText = false) => {
      if (typeof value === 'string')
        return isText && value ? `${MARK}${value}` : value;
      if (!value || typeof value !== 'object') return value;
      Object.keys(value).forEach(key => {
        value[key] = mark(value[key], isText || FIELDS.test(key));
      });
      return value;
    };
    const expectEveryDirection = least => {
      const marked = [...card().element.querySelectorAll('*')].filter(
        ({ childNodes, value }) =>
          value?.includes?.(MARK) ||
          [...childNodes].some(
            ({ nodeType, data }) =>
              nodeType === Node.TEXT_NODE && data.includes(MARK)
          )
      );
      expect(marked.length).toBeGreaterThanOrEqual(least);
      expect(marked.filter(item => !item.closest('[dir="auto"]'))).toEqual([]);
    };

    it.each([
      ['ready_reply_with_photo_and_buttons', 6],
      ['ready_order', 5],
      ['ready_order_summary_after_refusal', 6],
      ['notice_price_changed', 2],
      ['notice_no_answer', 1],
    ])('in %s', async (name, least) => {
      await show(name, data => {
        mark(data);
        const photo = data.suggestion?.customer_gets.find(
          part => part.type === 'photo'
        );
        if (photo) photo.caption = `${MARK}Caption`;
      });
      const why = wrapper.find('[aria-label="Why this?"]');
      if (why.exists()) await why.trigger('click');
      expectEveryDirection(least);
    });

    it('in Edit, also when the suggestion was refused', async () => {
      await show('ready_reply_handover', data => mark(data));
      await click('Edit');
      await settled();
      expectEveryDirection(2);
      await input().setValue(`${MARK}My own words`);
      comvorSuggestions.press.mockRejectedValue(
        failure(409, mark(fixture('notice_window_closed')))
      );
      await click('Send');
      expect(card().text()).toContain('24 hours');
      expectEveryDirection(2);
    });

    it('in the note', async () => {
      await show('ready_reply');
      await click('Edit');
      await settled();
      await input().setValue('My own words');
      reading('none');
      await click('Send');
      await pass(3000);
      comvorSuggestions.press.mockResolvedValue({
        data: mark(fixture('reason_note_draft')),
      });
      await click('Missing info');
      await settled();
      await click('Review and save');
      expectEveryDirection(2);
    });
  });

  it('tells screen readers when they are done with their sentence', async () => {
    await show('ready_reply');
    const region = wrapper.find('[data-testid="suggestion-news"]');
    expect(region.attributes('aria-live')).toBe('polite');
    expect(region.text()).toBe('New Comvor suggestion.');
  });

  it('changes nothing any more while it is being sent', async () => {
    await show('ready_reply_with_actions');
    await click('Edit');
    await settled();
    await input().setValue('My own words');
    reading('sending');
    await click('Send');
    await settled();
    const boxes = wrapper.findAll('input[type="checkbox"]');
    expect(boxes).toHaveLength(2);
    boxes.forEach(item => expect(item.element.disabled).toBe(true));
    expect(button('Cancel').attributes('aria-disabled')).toBe('true');
    await click('Cancel');
    expect(input().element.value).toBe('My own words');
  });

  it.each([
    [
      'an order with an ordinary button',
      'ready_order',
      suggestion => {
        suggestion.main_button = 'Send';
      },
    ],
    [
      'an action without its line',
      'ready_reply_close',
      suggestion => {
        suggestion.actions[0].line = '';
      },
    ],
  ])('offers no press for %s', async (_, name, change) => {
    await show(name, data => change(data.suggestion));
    expect(card().text()).toContain('needs a newer version');
    expect(labels()).toEqual(['Dismiss']);
  });
});

describe('in the conversation view', () => {
  it('stands right above the reply box, and is away while that is popped out', async () => {
    const page = shallowMount(MessagesView, {
      global: {
        plugins: [store],
        mocks: { $t: key => key, $route: { query: {} } },
        directives: { resize: {}, 'on-clickaway': {} },
      },
    });
    const box = page.findComponent({ name: 'ReplyBox' });
    const suggestion = () => page.findComponent(ComvorSuggestionCard);
    expect(suggestion().element.nextElementSibling).toBe(box.element);

    await box.vm.$emit('update:popOutReplyBox', true);
    expect(suggestion().exists()).toBe(false);
    page.unmount();
  });
});

describe('beside the reply box', () => {
  it('folds while a person writes their own reply, and unfolds on Show', async () => {
    await show('ready_reply');
    await writeOwn('Hi Mary, let me che');
    await settled();
    expect(card().text()).toContain('Suggestion hidden');
    expect(labels()).toEqual(['Show']);

    await click('Show');
    expect(labels()).toContain('Send');
    // The second click of a double click must not press what appeared.
    await click('Send');
    expect(comvorSuggestions.press).not.toHaveBeenCalled();
    await writeOwn('Hi Mary, let me check');
    expect(view()).toBe('folded');
  });

  it('folds on Private note', async () => {
    await show('ready_reply');
    store.dispatch('draftMessages/setReplyEditorMode', { mode: 'NOTE' });
    await flushPromises();
    expect(view()).toBe('folded');
    store.dispatch('draftMessages/setReplyEditorMode', { mode: 'REPLY' });
    await flushPromises();
    expect(view()).toBe('card');
  });

  it('does not take a signature for a reply', async () => {
    store.commit('sign', 'Aisha');
    await writeOwn('\n\n--\n\nAisha');
    await show('ready_reply');
    expect(view()).toBe('card');
  });

  it('shows nothing in a closed chat, and asks nothing', async () => {
    store.commit('chat', { id: chatId, status: 'resolved' });
    await show('ready_reply');
    expect(view()).toBe('none');
    expect(reads()).toBe(0);
    store.commit('chat', { id: chatId, status: 'open' });
    await settled();
    expect(view()).toBe('card');
  });
});

describe('focus and screen readers', () => {
  it('never takes the focus when a card arrives', async () => {
    const other = document.createElement('textarea');
    document.body.append(other);
    other.focus();
    await show('ready_reply');
    expect(document.activeElement).toBe(other);
    other.remove();
  });

  it('keeps the focus in the card after a press, not on another button', async () => {
    await show('ready_reply');
    button('Send').element.focus();
    reading('none');
    await click('Send');
    expect(document.activeElement).toBe(button('Sending…').element);
    await pass(2000);
    expect(document.activeElement).toBe(wrapper.element);
  });

  it('names the card only when there is one', async () => {
    await show('none');
    expect(wrapper.attributes('role')).toBeUndefined();
    reading('ready_reply');
    newMessage(chatId);
    await settled();
    expect(wrapper.attributes('role')).toBe('region');
    expect(wrapper.attributes('aria-label')).toBe('Comvor suggestion');
  });

  it('says a new card once, and nothing for writing or for every poll', async () => {
    const said = [];
    reading('writing');
    await mountCard();
    const observer = new MutationObserver(() => {
      if (news()) said.push(news());
    });
    observer.observe(wrapper.find('[data-testid="suggestion-news"]').element, {
      childList: true,
      characterData: true,
      subtree: true,
    });
    await pass(10000);
    reading('ready_reply');
    await pass(2000);
    store.commit('chat', { id: chatId, updated_at: 7 });
    await settled();
    reading('sending');
    await click('Send');
    await pass(10000);
    reading('none');
    await pass(2000);
    observer.disconnect();
    expect(said).toEqual(['New Comvor suggestion.', 'Sending…', 'Sent.']);
  });
});

describe('after an own reply', () => {
  const ME = { id: 1, type: 'user' };
  const reply = (id, changes = {}) => ({
    ...message(OUTGOING, id),
    status: 'sent',
    sender: ME,
    ...changes,
  });
  const messages = () => store.state.chats[chatId].messages;
  const setMessages = async list => {
    store.commit('chat', { id: chatId, messages: list });
    await flushPromises();
  };
  const canSend = () =>
    button('Send')?.attributes('aria-disabled') === 'false' ||
    (!!button('Send') && !button('Send').attributes('aria-disabled'));
  const slowRead = () => {
    const slow = later();
    comvorSuggestions.read.mockReturnValueOnce(slow.wait);
    return slow;
  };
  const isLive = async () => {
    await settled();
    return view() === 'card' && canSend();
  };

  describe('that is not new, stays as it was', () => {
    it('when the history loads after the card', async () => {
      await show('ready_reply');
      await setMessages([reply(5), message(INCOMING, 6), ...messages()]);
      expect(await isLive()).toBe(true);
      expect(reads()).toBe(1);
    });

    it('when the history loads while the first read is out', async () => {
      const first = slowRead();
      await mountCard();
      await setMessages([reply(5), ...messages()]);
      first.resolve(answer('ready_reply'));
      expect(await isLive()).toBe(true);
      expect(reads()).toBe(1);
    });

    it('when scrolling up brings older ones, also in Edit', async () => {
      await setMessages([reply(500), ...messages()]);
      await show('ready_reply');
      await click('Edit');
      await setMessages([reply(20), message(INCOMING, 21), ...messages()]);
      await setMessages([reply(10), ...messages()]);
      await settled();
      expect(view()).toBe('edit');
      expect(canSend()).toBe(true);
    });

    it('when the last message is an activity or a private note', async () => {
      await setMessages([
        message(INCOMING, 10),
        { ...message(2, 13) },
        { ...reply(14), private: true },
      ]);
      await show('ready_reply');
      await setMessages([reply(12), ...messages()]);
      expect(await isLive()).toBe(true);
    });

    it('when another chat was open meanwhile', async () => {
      await setMessages([message(INCOMING, 10), reply(11)]);
      await show('ready_reply');
      await click('Edit');
      await settled();
      await input().setValue('My own words');
      store.commit('select', otherChatId);
      await settled();
      store.commit('chat', { id: chatId, messages: [reply(3), ...messages()] });
      store.commit('select', chatId);
      await settled();
      expect(view()).toBe('edit');
      expect(canSend()).toBe(true);
    });
  });

  it('stays folded, without a Send, until a later read is answered', async () => {
    await show('ready_reply');
    await writeOwn('We open at 9');
    await settled();
    expect(view()).toBe('folded');

    const before = messages();
    const onItsWay = reply('temporary', { status: 'progress' });
    await setMessages([...before, onItsWay]);
    await writeOwn('');
    await pass(20000);
    expect(view()).toBe('folded');
    expect(reads()).toBe(1);

    const slow = slowRead();
    await setMessages([...before, reply()]);
    expect(reads()).toBe(2);
    await pass(5000);
    expect(view()).toBe('folded');
    slow.resolve(answer('ready_reply'));
    expect(await isLive()).toBe(true);
  });

  it('can be unfolded meanwhile, but not sent', async () => {
    await show('ready_reply');
    await setMessages([
      ...messages(),
      reply('temporary', { status: 'progress' }),
    ]);
    await settled();
    await click('Show');
    await settled();
    await click('Send');
    expect(view()).toBe('card');
    expect(comvorSuggestions.press).not.toHaveBeenCalled();
  });

  it('is not released by a read that began before it was accepted', async () => {
    await show('ready_reply');
    const before = messages();
    await setMessages([...before, reply('temporary', { status: 'progress' })]);
    const early = slowRead();
    store.commit('chat', { id: chatId, updated_at: 2 });
    await pass(1000);
    expect(reads()).toBe(2);
    const second = slowRead();
    await setMessages([...before, reply()]);
    early.resolve(answer('ready_reply'));
    await settled();
    expect(reads()).toBe(3);
    expect(view()).toBe('folded');
    second.resolve(answer('ready_reply'));
    expect(await isLive()).toBe(true);
  });

  it('counts also when the customer wrote before it was accepted', async () => {
    await show('ready_reply');
    const before = messages();
    const id = messageId + 1;
    messageId += 1;
    const theirs = message();
    await setMessages([
      ...before,
      reply('temporary', { status: 'progress' }),
      theirs,
    ]);
    await settled();
    const slow = slowRead();
    await setMessages([...before, reply(id), theirs]);
    await settled();
    expect(view()).toBe('folded');
    slow.resolve(answer('ready_reply'));
    expect(await isLive()).toBe(true);
  });

  it('is there again when the reply failed', async () => {
    await show('ready_reply');
    const before = messages();
    await setMessages([...before, reply('temporary', { status: 'progress' })]);
    await settled();
    await setMessages([...before, reply('temporary', { status: 'failed' })]);
    expect(await isLive()).toBe(true);
  });

  it.each(['the card', 'Edit'])(
    'from a second tab or the phone folds %s as well',
    async where => {
      await show('ready_reply');
      if (where === 'Edit') await click('Edit');
      const slow = slowRead();
      await setMessages([...messages(), reply()]);
      expect(reads()).toBe(2);
      await settled();
      expect(view()).toBe('folded');
      slow.resolve(answer('ready_reply'));
      await settled();
      expect(view()).toBe(where === 'Edit' ? 'edit' : 'card');
      expect(canSend()).toBe(true);
    }
  );

  it('folds a card that was unfolded with Show', async () => {
    await writeOwn('We open at 9');
    await show('ready_reply');
    await click('Show');
    expect(view()).toBe('card');
    comvorSuggestions.read.mockReturnValue(later().wait);
    await setMessages([...messages(), reply()]);
    expect(view()).toBe('folded');
  });

  it('does not fold for a private note or a bot', async () => {
    await show('ready_reply');
    comvorSuggestions.read.mockReturnValue(later().wait);
    await setMessages([
      ...messages(),
      reply(undefined, { private: true }),
      reply('temporary', { private: true, status: 'progress' }),
      reply(undefined, { sender: { id: 1, type: 'agent_bot' } }),
    ]);
    expect(await isLive()).toBe(true);
  });

  it('offers Try again when no read is answered', async () => {
    await show('ready_reply');
    comvorSuggestions.read.mockRejectedValue(failure(503));
    await setMessages([...messages(), reply()]);
    await pass(6000);
    expect(labels()).toEqual(['Try again']);
    reading('ready_reply');
    await click('Try again');
    expect(await isLive()).toBe(true);
  });
});

describe('after the computer slept', () => {
  const UNSURE = "We can't tell if this was sent. Check the chat first.";
  const sleep = minutes => vi.setSystemTime(Date.now() + minutes * 60 * 1000);
  const typeAndSend = async () => {
    await show('ready_reply');
    await click('Edit');
    await settled();
    await input().setValue('My own words');
  };
  const expectUnsure = () => {
    expect(card().text()).toContain(UNSURE);
    expect(news()).not.toContain('Sent.');
    expect(input().element.value).toBe('My own words');
    expect(labels()).toEqual(['Move to reply box']);
  };

  it('during the press, does not say Sent', async () => {
    const slow = later();
    comvorSuggestions.press.mockReturnValue(slow.wait);
    await typeAndSend();
    await click('Send');
    sleep(15);
    reading('none');
    slow.resolve({ data: { state: 'sending' } });
    await pass(3000);
    expectUnsure();
  });

  it('during a read about it, does not say Sent', async () => {
    await typeAndSend();
    const slow = later();
    comvorSuggestions.read.mockReturnValueOnce(slow.wait);
    await click('Send');
    await pass(2000);
    sleep(15);
    reading('none');
    slow.resolve(answer('sending'));
    await pass(3000);
    if (button('Try again')) await click('Try again');
    expectUnsure();
  });

  it('during the read that would say it, does not say Sent', async () => {
    await typeAndSend();
    const slow = later();
    comvorSuggestions.read.mockReturnValueOnce(slow.wait);
    await click('Send');
    await pass(2000);
    sleep(15);
    slow.resolve(answer('none'));
    await settled();
    expectUnsure();
  });

  it('knows nothing of a press that was never accepted', async () => {
    comvorSuggestions.press.mockRejectedValue(new Error('Network Error'));
    await typeAndSend();
    await click('Send');
    reading('none');
    await click('Try again');
    expectUnsure();
  });
});

describe('leaving a chat after a Send', () => {
  const UNSURE = "We can't tell if this was sent. Check the chat first.";
  const readsOf = id =>
    comvorSuggestions.read.mock.calls.filter(call => call[0] === id).length;
  const answers = {};
  const answerEach = () =>
    comvorSuggestions.read.mockImplementation(async id => {
      if (answers[id] instanceof Error) throw answers[id];
      return answers[id];
    });
  const sendAndLeave = async (name = 'ready_reply', label = 'Send') => {
    await show(name);
    answers[chatId] = answer('sending');
    answers[otherChatId] = answer('none');
    answerEach();
    await click(label);
    store.commit('select', otherChatId);
    await pass(0);
  };

  it('is followed every two seconds, for 90 seconds from the press', async () => {
    const slow = later();
    comvorSuggestions.press.mockReturnValue(slow.wait);
    await sendAndLeave();
    await pass(10000);
    expect(readsOf(chatId)).toBe(1);
    slow.resolve({ data: { state: 'sending' } });
    await pass(10000);
    expect(readsOf(chatId)).toBe(6);
    await pass(70000);
    expect(readsOf(chatId)).toBe(41);
    await pass(10 * 60000);
    expect(readsOf(chatId)).toBe(41);
    expect(wrapper.text()).toBe('');
  });

  it('knows the outcome much later, and says it once', async () => {
    await sendAndLeave();
    await pass(4000);
    answers[chatId] = answer('none');
    await pass(5 * 60000);
    const total = readsOf(chatId);
    expect(total).toBe(4);
    expect(wrapper.text()).toBe('');

    store.commit('select', chatId);
    await settled();
    expect(news()).toBe('Sent.');
    expect(view()).toBe('none');
    store.commit('select', otherChatId);
    await settled();
    store.commit('select', chatId);
    await settled();
    expect(news()).toBe('');
  });

  it('says nothing about it after ten minutes', async () => {
    await sendAndLeave();
    answers[chatId] = answer('none');
    await pass(11 * 60000);
    store.commit('select', chatId);
    await settled();
    expect(wrapper.text()).toBe('');
  });

  it('is followed when the Send itself closed the chat', async () => {
    await show('ready_reply_close');
    reading('none');
    await click('Send');
    store.commit('chat', { id: chatId, status: 'resolved' });
    await pass(5 * 60000);
    expect(reads()).toBe(2);
    expect(view()).toBe('none');
    reading('ready_reply', data => {
      data.suggestion.id = 99;
    });
    store.commit('chat', { id: chatId, status: 'open' });
    await settled();
    expect(card().text()).not.toContain(UNSURE);
    expect(view()).toBe('card');
  });

  it('is followed when the tab is in the background', async () => {
    await show('ready_reply');
    await click('Send');
    await setTab('hidden');
    reading('none');
    await pass(5 * 60000);
    await setTab('visible');
    expect(card().exists()).toBe(false);
    expect(reads()).toBe(3);
  });

  it('keeps typed text when it was refused meanwhile', async () => {
    await show('ready_reply');
    await click('Edit');
    await settled();
    await input().setValue('My own words');
    await click('Send');
    reading('send_409_stale', data => {
      data.notice.suggestion_id = 41;
    });
    store.commit('select', otherChatId);
    await pass(5 * 60000);
    store.commit('select', chatId);
    await settled();
    expect(input().element.value).toBe('My own words');
    expect(card().text()).not.toContain(UNSURE);
  });

  it.each([401, 403, 404])('stops on a %s, and cannot tell', async status => {
    await sendAndLeave();
    answers[chatId] = failure(status, {});
    await pass(60000);
    expect(readsOf(chatId)).toBe(2);
    answers[chatId] = answer('none');
    store.commit('select', chatId);
    await settled();
    expect(card().text()).toContain(UNSURE);
  });

  it('goes on after a read that failed', async () => {
    await sendAndLeave();
    answers[chatId] = failure(503, {});
    await pass(6000);
    answers[chatId] = answer('none');
    await pass(60000);
    expect(readsOf(chatId)).toBe(5);
  });

  it('is followed once, however often the chat is opened', async () => {
    await sendAndLeave();
    await pass(1000);
    store.commit('select', chatId);
    await pass(0);
    store.commit('select', otherChatId);
    await pass(0);
    const total = readsOf(chatId);
    await pass(10000);
    expect(readsOf(chatId)).toBe(total + 5);
  });

  it('is read once each time when the chat is open again', async () => {
    await sendAndLeave();
    await pass(1000);
    store.commit('select', chatId);
    await pass(0);
    const total = readsOf(chatId);
    await pass(10000);
    expect(readsOf(chatId)).toBe(total + 5);
  });

  it('stops at log-out, also in the open chat', async () => {
    await sendAndLeave();
    await pass(2000);
    answers[otherChatId] = answer('writing');
    newMessage(otherChatId);
    await pass(2000);
    const total = reads();
    emitter.emit('CHATWOOT_RESET');
    await pass(60000);
    expect(reads()).toBe(total);
    expect(view()).toBe('none');
  });

  it('starts nothing for a press that ends after log-out', async () => {
    const slow = later();
    comvorSuggestions.press.mockReturnValue(slow.wait);
    await sendAndLeave();
    emitter.emit('CHATWOOT_RESET');
    const total = reads();
    slow.resolve({ data: { state: 'sending' } });
    await pass(60000);
    expect(reads()).toBe(total);
  });

  it('goes on in a new card, when the press ends after the old one is gone', async () => {
    const slow = later();
    comvorSuggestions.press.mockReturnValue(slow.wait);
    await show('ready_reply');
    await click('Send');
    wrapper.unmount();
    reading('none');
    await mountCard();
    slow.resolve({ data: { state: 'sending' } });
    await pass(2000);
    expect(news()).toBe('Sent.');
    expect(view()).toBe('none');
  });
});

describe('when the first read of a chat fails', () => {
  it.each([[0], [500], [503]])(
    'tries again after 3 and 10 seconds: %s',
    async status => {
      const error = status ? failure(status, {}) : new Error('Network Error');
      comvorSuggestions.read.mockRejectedValue(error);
      await mountCard();
      await pass(2900);
      expect(reads()).toBe(1);
      await pass(200);
      expect(reads()).toBe(2);
      await pass(6800);
      expect(reads()).toBe(2);
      await pass(200);
      expect(reads()).toBe(3);
      await pass(30 * 60000);
      expect(reads()).toBe(3);
      expect(wrapper.text()).toBe('');

      reading('ready_reply');
      newMessage(chatId);
      await settled();
      expect(view()).toBe('card');
    }
  );

  it('does so as well in a chat with an own reply', async () => {
    const own = { ...message(OUTGOING), sender: { id: 1, type: 'user' } };
    store.commit('chat', { id: chatId, messages: [own, message()] });
    comvorSuggestions.read.mockRejectedValue(failure(503, {}));
    await mountCard();
    await pass(9900);
    expect(reads()).toBe(2);
    await pass(200);
    expect(reads()).toBe(3);
    await pass(60000);
    expect(reads()).toBe(3);
  });

  it('does so again each time the chat is opened', async () => {
    comvorSuggestions.read.mockRejectedValue(failure(503, {}));
    await mountCard();
    await pass(4000);
    reading('ready_reply');
    await pass(7000);
    reading('none');
    await click('Send');
    store.commit('select', otherChatId);
    await pass(3000);
    comvorSuggestions.read.mockRejectedValue(failure(503, {}));
    const total = reads();
    store.commit('select', chatId);
    await pass(11000);
    expect(reads()).toBe(total + 3);
  });

  it('shows the card at the second try', async () => {
    comvorSuggestions.read.mockRejectedValueOnce(failure(503, {}));
    comvorSuggestions.read.mockImplementation(async () =>
      answer('ready_reply')
    );
    await mountCard();
    await pass(3100);
    expect(view()).toBe('card');
    await pass(60000);
    expect(reads()).toBe(2);
  });

  it('reads at once for a message of the customer in the first minute', async () => {
    comvorSuggestions.read.mockRejectedValue(failure(503, {}));
    await mountCard();
    await pass(20000);
    reading('ready_reply');
    newMessage(chatId);
    await settled();
    expect(view()).toBe('card');
  });

  it('does not take the tries along to another chat', async () => {
    comvorSuggestions.read.mockRejectedValue(failure(503, {}));
    await mountCard();
    store.commit('select', otherChatId);
    await pass(30000);
    expect(
      comvorSuggestions.read.mock.calls.filter(([id]) => id === chatId)
    ).toHaveLength(1);
  });
});

describe('the pause after a 401, 403 or 404', () => {
  const PAUSE = 5 * 60 * 1000;

  it.each([401, 403, 404])(
    '%s: an account that had no answer yet is not read for five minutes',
    async status => {
      comvorSuggestions.read.mockRejectedValue(failure(status, {}));
      await mountCard();
      reading('ready_reply');
      store.commit('select', otherChatId);
      await settled();
      await setTab('hidden');
      await setTab('visible');
      await pass(PAUSE - 5000);
      expect(reads()).toBe(1);
      expect(view()).toBe('none');
      await pass(5000);
      store.commit('select', chatId);
      await settled();
      expect(view()).toBe('card');
    }
  );

  it.each([401, 403, 404])(
    '%s for a chat this person may not see: the others keep their card',
    async status => {
      await show('ready_reply');
      const third = otherChatId + 1;
      store.commit('chat', { ...store.state.chats[otherChatId], id: third });
      comvorSuggestions.read.mockImplementation(async id => {
        if (id === otherChatId) throw failure(status, {});
        return answer('ready_reply');
      });
      store.commit('select', otherChatId);
      await pass(20000);
      expect(view()).toBe('none');
      store.commit('select', chatId);
      await settled();
      expect(view()).toBe('card');
      newMessage(chatId);
      await settled();
      await click('Send');
      expect(presses('send')).toHaveLength(1);
      store.commit('select', third);
      await settled();
      expect(view()).toBe('card');
    }
  );

  it('404 pauses only its chat once the account had an answer', async () => {
    await show('none');
    comvorSuggestions.read.mockRejectedValue(failure(404, {}));
    newMessage(chatId);
    await settled();
    expect(reads()).toBe(2);
    reading('ready_reply');
    newMessage(chatId);
    await pass(PAUSE - 2000);
    expect(reads()).toBe(2);
    await pass(2000);
    expect(view()).toBe('card');
  });

  it.each([401, 403])(
    '%s pauses nothing once the account had an answer',
    async status => {
      await show('none');
      comvorSuggestions.read.mockRejectedValue(failure(status, {}));
      newMessage(chatId);
      await pass(60000);
      // Its two tries more, as after any other failure.
      expect(reads()).toBe(4);
      reading('ready_reply');
      newMessage(chatId);
      await settled();
      expect(view()).toBe('card');
    }
  );

  it('reads about a message of the customer when it ends', async () => {
    comvorSuggestions.read.mockRejectedValue(failure(404, {}));
    await mountCard();
    await pass(60000);
    newMessage(chatId);
    newMessage(chatId);
    await pass(PAUSE - 61000);
    expect(reads()).toBe(1);
    reading('ready_reply');
    await pass(2000);
    expect(reads()).toBe(2);
    expect(view()).toBe('card');
  });

  it('reads when it ends in a chat that was opened meanwhile', async () => {
    comvorSuggestions.read.mockRejectedValue(failure(404, {}));
    await mountCard();
    await pass(1000);
    newMessage(otherChatId);
    store.commit('select', otherChatId);
    await setTab('hidden');
    await setTab('visible');
    reading('ready_reply');
    await pass(PAUSE);
    expect(reads()).toBe(2);
    expect(view()).toBe('card');
  });

  it('does not begin by itself again and again', async () => {
    comvorSuggestions.read.mockRejectedValue(failure(404, {}));
    await mountCard();
    await pass(60 * 60000);
    expect(reads()).toBe(1);
    newMessage(chatId);
    await pass(60 * 60000);
    expect(reads()).toBe(2);
  });

  it.each([401, 403])(
    'says after a %s that Comvor was not reached, with Try again',
    async status => {
      await show('ready_reply');
      comvorSuggestions.read.mockRejectedValue(failure(status, {}));
      newMessage(chatId);
      await pass(6000);
      expect(card().text()).toContain("Couldn't reach Comvor.");
      reading('ready_reply');
      await click('Try again');
      expect(view()).toBe('card');
    }
  );
});

describe('Retry-After', () => {
  const tooMany = after => {
    const error = failure(429, {});
    error.response.headers = after ? { 'retry-after': after } : {};
    return error;
  };

  it.each([
    ['20', 20],
    [undefined, 60],
    ['nonsense', 60],
    ['86400', 600],
  ])('%s: reads again after %s seconds', async (after, seconds) => {
    comvorSuggestions.read.mockRejectedValue(tooMany(after));
    await mountCard();
    newMessage(chatId);
    await pass(seconds * 1000 - 100);
    expect(reads()).toBe(1);
    reading('ready_reply');
    await pass(200);
    expect(reads()).toBe(2);
    expect(view()).toBe('card');
  });

  it('counts for a press too, but not for Try again', async () => {
    await show('ready_reply');
    comvorSuggestions.press.mockRejectedValue(tooMany('30'));
    await click('Send');
    newMessage(chatId);
    await pass(20000);
    expect(reads()).toBe(1);
    await click('Try again');
    expect(reads()).toBe(2);
    expect(view()).toBe('card');
  });

  it('never leaves a Send off in silence, in any chat of the account', async () => {
    await show('ready_reply');
    await click('Edit');
    await settled();
    await input().setValue('My own words');
    store.commit('select', otherChatId);
    await settled();
    comvorSuggestions.read.mockRejectedValue(tooMany('30'));
    newMessage(otherChatId);
    await settled();
    newMessage(chatId);
    store.commit('select', chatId);
    await settled();
    expect(input().element.value).toBe('My own words');
    expect(card().text()).toContain('Too many tries.');
    expect(labels()).toEqual(['Try again']);
  });

  it('says so instead of Sending, when a press waits for it', async () => {
    await show('ready_reply');
    reading('sending');
    await click('Send');
    store.commit('select', otherChatId);
    comvorSuggestions.read.mockRejectedValue(tooMany('600'));
    await settled();
    store.commit('select', chatId);
    await settled();
    expect(labels()).toEqual(['Try again']);
  });

  it('is not asked for ever', async () => {
    comvorSuggestions.read.mockRejectedValue(tooMany('20'));
    await mountCard();
    await pass(60 * 60000);
    expect(reads()).toBe(3);
  });
});

describe('always above the buttons', () => {
  const body = () => wrapper.find('.overflow-y-auto');
  const outside = () => card().text().replace(body().text(), '');
  const makeHigh = (scrollHeight, clientHeight) => {
    vi.spyOn(Element.prototype, 'scrollHeight', 'get').mockReturnValue(
      scrollHeight
    );
    vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(
      clientHeight
    );
  };

  it('says what Send will also do, outside the part that scrolls', async () => {
    await show('ready_reply_with_actions');
    expect(body().text()).not.toContain('Send will also');
    expect(outside()).toContain('Send will also hand this to the team');
    expect(outside()).toContain('Send will also close this chat');
  });

  it('has the boxes of Edit there too', async () => {
    await show('ready_reply_with_actions');
    await click('Edit');
    expect(body().findAll('input[type=checkbox]')).toHaveLength(0);
    expect(wrapper.findAll('input[type=checkbox]')).toHaveLength(2);
  });

  it.each(['ready_order', 'ready_order_summary'])(
    'repeats the total of %s only when it does not fit',
    async name => {
      await show(name);
      expect(outside()).not.toContain('Total');
      wrapper.unmount();
      makeHigh(400, 100);
      await show(name);
      expect(outside()).toMatch(/Total MVR \d+/);
      expect(outside()).toBe(outside().replace(/Total.*Total/, ''));
    }
  );

  it('repeats no total for a reply', async () => {
    makeHigh(400, 100);
    await show('ready_reply_close');
    expect(card().text()).not.toContain('Total');
  });
});

describe('a way out of Edit', () => {
  const UNSURE = "We can't tell if this was sent. Check the chat first.";

  it('400 with only a box unticked offers Cancel, and the card is back', async () => {
    comvorSuggestions.press.mockRejectedValue(failure(400, {}));
    await show('ready_reply_with_actions');
    await click('Edit');
    await settled();
    await wrapper.findAll('input[type=checkbox]')[0].setValue(false);
    await click('Send');
    expect(card().text()).toContain('Something went wrong.');
    expect(labels()).toEqual(['Cancel']);
    await settled();
    await click('Cancel');
    expect(labels()).toEqual(['Dismiss', 'Edit', 'Send']);
  });

  it('400 with nothing changed offers Cancel as well', async () => {
    comvorSuggestions.press.mockRejectedValue(failure(400, {}));
    await show('ready_reply');
    await click('Edit');
    await settled();
    await click('Send');
    expect(labels()).toEqual(['Cancel']);
  });

  const lose = async text => {
    comvorSuggestions.press.mockRejectedValue(new Error('Network Error'));
    comvorSuggestions.read.mockRejectedValue(new Error('Network Error'));
    await click('Edit');
    await settled();
    if (text) await input().setValue(text);
    await click('Send');
    await settled();
  };

  it('a lost Send warns, and the text can go to the reply box', async () => {
    await show('ready_reply');
    await lose('My own words');
    expect(card().text()).toContain(`Couldn't reach Comvor.`);
    expect(card().text()).toContain(UNSURE);
    expect(news()).toContain(UNSURE);
    expect(labels()).toEqual(['Move to reply box', 'Try again']);
    await click('Move to reply box');
    expect(replyBox).toHaveBeenCalledWith('My own words');
    await settled();
    expect(card().text()).toBe(`${UNSURE}Dismiss`);
    await click('Dismiss');
    expect(button('Send')).toBeUndefined();
    expect(presses('send')).toHaveLength(1);
  });

  it('a lost Send without typed text has Close', async () => {
    await show('ready_reply');
    await lose('');
    expect(labels()).toEqual(['Close', 'Try again']);
    await click('Close');
    expect(replyBox).not.toHaveBeenCalled();
    await settled();
    expect(card().text()).toBe(`${UNSURE}Dismiss`);
  });

  it('a lost Send that never arrived brings the card back', async () => {
    await show('ready_reply');
    await lose('');
    reading('ready_reply');
    await click('Close');
    await settled();
    expect(labels()).toEqual(['Dismiss', 'Edit', 'Send']);
  });

  it('comes back with the warning when the reply box did not take it', async () => {
    emitter.off(BUS_EVENTS.INSERT_INTO_NORMAL_EDITOR, replyBox);
    await show('ready_reply');
    await lose('My own words');
    await click('Move to reply box');
    await pass(3000);
    expect(input().element.value).toBe('My own words');
    expect(card().text()).toContain(UNSURE);
    expect(button('Send')).toBeUndefined();
  });

  it('a private note is no answer of a colleague', async () => {
    await show('ready_reply');
    await click('Edit');
    await settled();
    await input().setValue('My own words');
    reading('none');
    const { messages } = store.state.chats[chatId];
    store.commit('chat', {
      id: chatId,
      messages: [...messages, { ...message(OUTGOING), private: true }],
    });
    await settled();
    expect(card().text()).not.toContain('A colleague already answered this.');
    expect(card().text()).toContain('This suggestion is out of date.');

    newMessage(chatId, OUTGOING);
    await settled();
    expect(card().text()).toContain('A colleague already answered this.');
  });
});

describe('the emoji menu of the reply box', () => {
  const openMenu = async () => {
    const menu = document.createElement('div');
    menu.className = 'emoji-dialog';
    wrapper.element.parentElement.append(menu);
    await flushPromises();
    return menu;
  };
  const closeMenu = async menu => {
    menu.remove();
    await flushPromises();
  };

  it.each(['the card', 'Edit'])(
    'folds %s while it is open, as typing does',
    async where => {
      await show('ready_reply');
      if (where === 'Edit') await click('Edit');
      const before = view();
      const menu = await openMenu();
      expect(view()).toBe('folded');
      expect(card().text()).toBe('Suggestion hiddenShow');
      await closeMenu(menu);
      expect(view()).toBe(before);
    }
  );

  it('folds a card that was unfolded with Show', async () => {
    await writeOwn('We open at 9');
    await show('ready_reply');
    await click('Show');
    expect(view()).toBe('card');
    await openMenu();
    expect(view()).toBe('folded');
  });

  it('needs one press on Show, which closes the menu too', async () => {
    await writeOwn('We open at 9');
    await show('ready_reply');
    const menu = await openMenu();
    await settled();
    await click('Show');
    await closeMenu(menu);
    expect(view()).toBe('card');
    await openMenu();
    expect(view()).toBe('folded');
  });

  it('is not looked for any more when the card is gone', async () => {
    const stop = vi.spyOn(MutationObserver.prototype, 'disconnect');
    await show('ready_reply');
    expect(stop).not.toHaveBeenCalled();
    wrapper.unmount();
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it('leaves a card alone that is on its way', async () => {
    await show('sending');
    await openMenu();
    expect(view()).toBe('card');
  });

  it('leaves a line and an empty card alone', async () => {
    await show('notice_no_answer');
    await openMenu();
    expect(view()).toBe('notice');
    wrapper.unmount();
    await show('none');
    await openMenu();
    expect(view()).toBe('none');
  });
});

describe('in a very low window', () => {
  let room;
  let bottom;
  const isTall = () => 'data-comvor-tall' in card().attributes();
  // The conversation view around the card and a reply box that ends at `bottom`.
  const showIn = async (height, name) => {
    room = height;
    const pane = document.createElement('div');
    document.body.append(pane);
    vi.spyOn(pane, 'clientHeight', 'get').mockImplementation(() => room);
    reading(name);
    wrapper = mount(ComvorSuggestionCard, {
      attachTo: pane,
      global: { plugins: [store] },
    });
    const replyBoxElement = document.createElement('div');
    replyBoxElement.className = 'reply-box';
    vi.spyOn(replyBoxElement, 'getBoundingClientRect').mockReturnValue({
      bottom,
    });
    wrapper.element.after(replyBoxElement);
    await settled();
    return pane;
  };
  const setWindow = isLow => {
    window.matchMedia = vi.fn(query => ({
      matches: isLow && query === '(max-height: 560px)',
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    }));
  };
  const { matchMedia } = window;
  beforeEach(() => {
    setWindow(true);
    bottom = 350;
  });
  afterEach(() => {
    window.matchMedia = matchMedia;
    document.body.innerHTML = '';
  });
  const menuIn = async (pane, name = 'emoji-dialog') => {
    const menu = document.createElement('div');
    menu.className = name;
    pane.querySelector('.reply-box').append(menu);
    await flushPromises();
  };

  it.each(['ready_reply', 'ready_order_long', 'notice_no_answer'])(
    '%s scrolls with the reply box only when the two do not fit',
    async name => {
      await showIn(365, name);
      expect(isTall()).toBe(true);
      wrapper.unmount();
      await showIn(366, name);
      expect(isTall()).toBe(false);
    }
  );

  // Without scrolling the two may take 25rem, or all but 4rem.
  it.each([
    [401, 440, true],
    [400, 440, false],
    [437, 500, true],
    [436, 500, false],
  ])('%s px in a view of %s px: %s', async (height, pane, scrolls) => {
    bottom = height;
    await showIn(pane, 'ready_reply');
    expect(isTall()).toBe(scrolls);
  });

  it.each([
    [384, false],
    [385, true],
  ])(
    '%s px in a view of 400 px, of which the message list keeps 16: %s',
    async (height, scrolls) => {
      bottom = height;
      await showIn(400, 'ready_reply');
      expect(isTall()).toBe(scrolls);
    }
  );

  it('goes on when the scrolling squeezes the banner, or it would flicker', async () => {
    bottom = 385;
    const pane = await showIn(400, 'notice_no_answer');
    const change = async height => {
      pane.querySelector('.reply-box').getBoundingClientRect.mockReturnValue({
        bottom: height,
      });
      pane.querySelector('.reply-box').append(document.createElement('p'));
      await flushPromises();
    };
    expect(isTall()).toBe(true);
    await change(377);
    expect(isTall()).toBe(true);
    await change(368);
    expect(isTall()).toBe(false);
    await change(377);
    expect(isTall()).toBe(false);
  });

  it('does so when the banner above the reply box takes the room', async () => {
    const pane = await showIn(500, 'notice_no_answer');
    room = 300;
    pane.querySelector('.reply-box').before(document.createElement('p'));
    await flushPromises();
    expect(isTall()).toBe(true);
  });

  it('never does so in another window', async () => {
    setWindow(false);
    await showIn(300, 'ready_reply');
    expect(isTall()).toBe(false);
  });

  it('cuts nothing off the emoji menu', async () => {
    const pane = await showIn(300, 'ready_reply');
    await menuIn(pane);
    expect(view()).toBe('folded');
    expect(isTall()).toBe(false);
  });

  it.each([
    ['notice_no_answer', false],
    ['ready_reply', true],
  ])('%s with the AI menu open scrolls: %s', async (name, scrolls) => {
    const pane = await showIn(300, name);
    const before = view();
    expect(isTall()).toBe(true);
    await menuIn(pane, 'n-dropdown-body');
    expect(view()).toBe(before);
    expect(isTall()).toBe(scrolls);
  });

  it('folds a refusal for the emoji menu too, which typing does not', async () => {
    const pane = await showIn(300, 'notice_price_changed');
    await menuIn(pane);
    expect(view()).toBe('folded');
    pane.querySelector('.emoji-dialog').remove();
    await flushPromises();
    expect(view()).toBe('notice');
  });

  const closeMenuIn = async pane => {
    pane.querySelector('.emoji-dialog').remove();
    await flushPromises();
  };

  it('folds an edit that cannot be sent for it, and the text is there after', async () => {
    const pane = await showIn(300, 'ready_reply');
    await click('Edit');
    await settled();
    await input().setValue('My own words');
    reading('writing');
    newMessage(chatId);
    await settled();
    expect(card().text()).toContain('The customer wrote again.');
    await menuIn(pane);
    expect(view()).toBe('folded');
    await closeMenuIn(pane);
    expect(view()).toBe('edit');
    expect(input().element.value).toBe('My own words');
  });

  it('folds the note form for it, and the note is there after', async () => {
    comvorSuggestions.press.mockImplementation(async (chat, id, action) =>
      action === 'reason'
        ? answer('reason_note_draft')
        : { data: { state: 'sending' } }
    );
    const pane = await showIn(300, 'ready_reply');
    await click('Edit');
    await settled();
    await input().setValue('My own words');
    reading('none');
    await click('Send');
    await pass(3000);
    await click('Wrong fact');
    await settled();
    await click('Review and save');
    await settled();
    expect(view()).toBe('form');
    const title = wrapper.find('input[type=text]');
    await title.setValue('Opening hours');
    await menuIn(pane);
    expect(view()).toBe('folded');
    await closeMenuIn(pane);
    expect(view()).toBe('form');
    expect(wrapper.find('input[type=text]').element.value).toBe(
      'Opening hours'
    );
  });

  it('leaves a refusal that is one line alone', async () => {
    const pane = await showIn(300, 'notice_no_answer');
    await menuIn(pane);
    expect(view()).toBe('notice');
  });

  it('keeps a refusal in another window', async () => {
    setWindow(false);
    const pane = await showIn(300, 'notice_price_changed');
    await menuIn(pane);
    expect(view()).toBe('notice');
  });

  it('says who is typing where the scrolling hides it', async () => {
    const typing = () => wrapper.find('[data-testid="suggestion-typing"]');
    await showIn(300, 'ready_reply');
    expect(typing().exists()).toBe(false);
    store.commit('type', ['Mary']);
    await flushPromises();
    expect(typing().text()).toBe('Mary is typing');
    expect(typing().attributes('aria-hidden')).toBe('true');
    wrapper.unmount();
    await showIn(500, 'ready_reply');
    expect(typing().exists()).toBe(false);
  });
});

describe('late replies, pauses and typed text left alone', () => {
  const ME = { id: 1, type: 'user' };
  const reply = (id, sender = ME) => ({
    ...message(OUTGOING, id),
    status: 'sent',
    sender,
  });
  const add = async (...added) => {
    const { messages } = store.state.chats[chatId];
    store.commit('chat', { id: chatId, messages: [...messages, ...added] });
    await flushPromises();
  };

  it.each([401, 403])(
    'a chat without a suggestion is not asked for every ten seconds after a %s',
    async status => {
      await show('none', data => {
        data.poll_after_ms = 10000;
      });
      comvorSuggestions.read.mockRejectedValue(failure(status, {}));
      await pass(9000);
      expect(reads()).toBe(2);
      await pass(20 * 60000);
      expect(reads()).toBe(2);

      reading('ready_reply');
      newMessage(chatId);
      await settled();
      expect(view()).toBe('card');
    }
  );

  it('is still asked for every ten seconds after a 503', async () => {
    await show('none', data => {
      data.poll_after_ms = 10000;
    });
    comvorSuggestions.read.mockRejectedValue(failure(503, {}));
    await pass(9000);
    expect(reads()).toBe(2);
    await pass(10000);
    expect(reads()).toBe(3);
  });

  it('an own reply that arrives after a newer message holds Send for one read', async () => {
    const late = messageId + 1;
    messageId += 1;
    await show('ready_reply');
    await add(message(INCOMING));
    await settled();
    expect(view()).toBe('card');

    const slow = later();
    comvorSuggestions.read.mockReturnValueOnce(slow.wait);
    const before = reads();
    await add(reply(late));
    expect(reads()).toBe(before + 1);
    await settled();
    expect(view()).toBe('folded');
    await click('Show');
    await settled();
    await click('Send');
    expect(comvorSuggestions.press).not.toHaveBeenCalled();

    slow.resolve(answer('ready_reply'));
    await settled();
    await click('Send');
    expect(presses('send')).toHaveLength(1);
  });

  it('an own reply that was asked about holds nothing when the chat changes', async () => {
    await show('ready_reply');
    await add(reply());
    await settled();
    comvorSuggestions.read.mockReturnValue(later().wait);
    const before = reads();
    store.commit('chat', { id: chatId, updated_at: 9 });
    await settled();
    expect(reads()).toBe(before + 1);
    expect(view()).toBe('card');
    await click('Send');
    expect(presses('send')).toHaveLength(1);
  });

  it.each([
    ['of a colleague', { id: 2, type: 'user' }],
    ['of a bot with the same id', { id: 1, type: 'agent_bot' }],
  ])('a late reply %s holds nothing', async (_, sender) => {
    const late = messageId + 1;
    messageId += 1;
    await show('ready_reply');
    await add(message(INCOMING));
    await settled();
    comvorSuggestions.read.mockReturnValue(later().wait);
    await add(reply(late, sender));
    await settled();
    expect(view()).toBe('card');
    await click('Send');
    expect(presses('send')).toHaveLength(1);
  });

  // An own reply holds the card until comvor-api was asked. What a colleague
  // sent is told by comvor-api itself.
  it('a new reply of a colleague does not fold the card like an own one', async () => {
    await show('ready_reply');
    comvorSuggestions.read.mockReturnValue(later().wait);
    await add(reply(undefined, { id: 2, type: 'user' }));
    await settled();
    expect(view()).toBe('card');
    await click('Send');
    expect(presses('send')).toHaveLength(1);
  });

  it('an answer to Try again ends the pause of the account', async () => {
    await show('ready_reply');
    comvorSuggestions.read.mockRejectedValue(failure(429, {}));
    newMessage(chatId);
    await settled();
    expect(labels()).toEqual(['Try again']);
    reading('ready_reply');
    await click('Try again');
    expect(view()).toBe('card');

    const before = reads();
    store.commit('select', otherChatId);
    await settled();
    expect(reads()).toBe(before + 1);
    expect(view()).toBe('card');
  });

  describe('typed text whose suggestion is gone', () => {
    const typeThen = async next => {
      await show('ready_reply');
      await click('Edit');
      await settled();
      await input().setValue('My own words');
      reading('none');
      await add(next);
      await settled();
      return card().text();
    };

    it('does not say that the customer wrote when a colleague left a private note', async () => {
      const text = await typeThen({ ...message(OUTGOING), private: true });
      expect(text).toContain('This suggestion is out of date.');
      expect(text).not.toContain('The customer wrote again.');
      expect(text).not.toContain('A colleague already answered this.');
    });

    it('says so when the customer did', async () => {
      expect(await typeThen(message(INCOMING))).toContain(
        'The customer wrote again.'
      );
    });
  });
});

describe('the words beside an order', () => {
  const ORDER = 'ready_order_with_words';
  const SAID_YES = fixture(ORDER).suggestion.said_yes;
  const box = () => wrapper.find('[data-testid="suggestion-order"]');
  const texts = () =>
    wrapper
      .findAll('[data-testid="suggestion-text"]')
      .map(item => item.element.textContent);
  const edit = async (name = ORDER, change = undefined) => {
    await show(name, change);
    await click('Edit');
    await settled();
  };
  const refuse = name =>
    comvorSuggestions.press.mockRejectedValue(failure(409, fixture(name)));

  describe('Edit', () => {
    it.each([
      [ORDER, 'Send and place order'],
      ['ready_order_summary', 'Send'],
    ])('of %s changes the words, and nothing else', async (name, send) => {
      await show(name);
      expect(labels()).toEqual(['Dismiss', 'Edit', send]);
      const before = { order: box().text(), texts: texts() };

      await click('Edit');
      expect(input().element.value).toBe(fixture(name).suggestion.text);
      expect(document.activeElement).toBe(input().element);
      expect(box().text()).toBe(before.order);
      expect(texts()).toEqual(before.texts.slice(1));
      expect(labels()).toEqual(['Cancel', send]);
    });

    it('is not offered when the chat takes no reply', async () => {
      await show(ORDER, ({ suggestion }) => {
        suggestion.can_reply = false;
      });
      expect(labels()).toEqual(['Dismiss']);
    });

    it('has the hand-over as a line, not as a box to untick', async () => {
      await edit();
      expect(wrapper.find('input[type="checkbox"]').exists()).toBe(false);
      expect(wrapper.find('[data-testid="suggestion-action"]').text()).toBe(
        'Send will also hand this to the team'
      );
      expect(card().text()).not.toContain('Hand this to the team');
    });

    it('sends only the words, says that it places the order, and asks', async () => {
      await edit();
      await input().setValue(' We deliver on Sunday. ');
      reading('sending_order');
      await click('Send and place order');
      expect(view()).toBe('placing');
      expect(news()).toBe('Placing the order…');
      await pass(2000);
      expect(view()).toBe('placing');
      reading('none');
      await pass(2000);

      expect(presses('send')).toEqual([
        [chatId, 41, 'send', { text: 'We deliver on Sunday.' }],
      ]);
      expect(card().text()).toContain('Sent. What was wrong? (optional)');
    });

    it.each([
      [ORDER, 'Send and place order', ''],
      ['ready_order_summary', 'Send', '  '],
    ])('of %s sends an empty text as one', async (name, send, text) => {
      await edit(name);
      await input().setValue(text);
      expect(button(send).attributes('aria-disabled')).toBe('false');
      reading('none');
      await click(send);
      await pass(2000);
      expect(presses('send')).toEqual([[chatId, 41, 'send', { text: '' }]]);
      expect(card().text()).toContain('What was wrong?');
    });

    it('says what an empty box means, while the order can still go', async () => {
      const HINT = 'Leave empty to send only the order.';
      await edit('ready_order_summary');
      expect(input().attributes('placeholder')).toBe(HINT);
      wrapper.unmount();

      store.commit('select', otherChatId);
      await edit();
      expect(input().attributes('placeholder')).toBe(HINT);
      await input().setValue('');
      reading('none');
      newMessage(otherChatId);
      await settled();
      expect(view()).toBe('edit');
      expect(input().attributes('placeholder')).toBeUndefined();
    });

    it('says nothing of the kind for a reply', async () => {
      await edit('ready_reply_handover');
      expect(input().attributes('placeholder')).toBeUndefined();
    });

    it('has its box also when there are no words yet', async () => {
      await edit(ORDER, ({ suggestion }) => {
        suggestion.text = '';
        suggestion.customer_gets[0].text = '';
      });
      expect(input().element.value).toBe('');
    });

    it('takes the room of an order', async () => {
      await edit();
      expect(card().attributes('data-comvor-suggestion')).toBe('order');
      expect(card().classes()).toContain('max-h-[64dvh]');
    });

    it('repeats the total above the button when the order does not fit', async () => {
      vi.spyOn(Element.prototype, 'scrollHeight', 'get').mockReturnValue(400);
      vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(100);
      await edit();
      expect(wrapper.find('[data-testid="suggestion-total"]').text()).toBe(
        'Total MVR 450'
      );
    });
  });

  it('draws nothing for words that were deleted', async () => {
    await show('sending_order_summary');
    expect(view()).toBe('card');
    expect(texts()).toEqual(['Shall I place this order?']);
    expect(box().element.parentElement.firstElementChild).toBe(box().element);
  });

  it('marks no piece of an order in them', async () => {
    const words = 'Keep your (order number) and (payment link).';
    await show(ORDER, ({ suggestion }) => {
      suggestion.order.payment_link = true;
      suggestion.text = words;
      suggestion.customer_gets[0].text = words;
      suggestion.customer_gets[1].text = '(order number) (payment link)';
    });
    expect(texts()[0]).toBe(words);
    expect(
      wrapper.findAll('.bg-n-slate-4.rounded').map(item => item.text())
    ).toEqual(['(order number)', '(payment link)']);
    expect(
      wrapper.find('[data-testid="suggestion-text"]').findAll('span')
    ).toHaveLength(1);
  });

  describe('what the customer wrote after the yes', () => {
    const saidYes = () => wrapper.find('[data-testid="suggestion-said-yes"]');

    it('stands in full above the order, also in Edit', async () => {
      const long = `Mary said yes to this order at 14:00. Since then: \u2068"${'ނުގެންނާތި '.repeat(8)}"\u2069, "stop please", a photo.`;
      await show(ORDER, ({ suggestion }) => {
        suggestion.said_yes = long;
      });
      const expectAll = () => {
        expect(saidYes().element.textContent.trim()).toBe(long);
        expect(saidYes().attributes('dir')).toBe('auto');
        expect(saidYes().html()).not.toMatch(/line-clamp|truncate|data-clamp/);
        expect(saidYes().element.compareDocumentPosition(box().element)).toBe(
          Node.DOCUMENT_POSITION_FOLLOWING
        );
        expect(card().text()).not.toContain('The customer said yes.');
      };
      expectAll();
      await click('Edit');
      expectAll();
    });

    it.each([[undefined], [''], [' ']])(
      'is the fixed line when the api says %j',
      async value => {
        await show(ORDER, ({ suggestion }) => {
          suggestion.said_yes = value;
        });
        expect(saidYes().text()).toBe('The customer said yes.');
      }
    );

    it('takes the place of "Why this?", which says the same', async () => {
      const why = () => wrapper.find('[aria-label="Why this?"]');
      await show(ORDER);
      expect(why().exists()).toBe(false);
      wrapper.unmount();

      await show(ORDER, ({ suggestion }) => {
        suggestion.said_yes = ' ';
      });
      expect(why().exists()).toBe(true);
      wrapper.unmount();

      // Not shown there, so it takes the place of nothing.
      await show('ready_order_summary', ({ suggestion }) => {
        suggestion.said_yes = SAID_YES;
      });
      expect(why().exists()).toBe(true);
    });

    it('is not on a card that places no order', async () => {
      await show('ready_order_summary', ({ suggestion }) => {
        suggestion.said_yes = SAID_YES;
      });
      expect(saidYes().exists()).toBe(false);
    });
  });

  describe('when the order can no longer be placed', () => {
    const expectOnlyWords = text => {
      expect(input().element.value).toBe(text);
      expect(box().exists()).toBe(false);
      expect(card().text()).not.toContain('said yes');
      expect(card().text()).not.toContain('Then the customer gets');
      expect(card().text()).not.toContain('Send will also');
      expect(button('Send and place order')).toBeUndefined();
    };

    it('keeps only the typed words when the customer writes, also beside a new order', async () => {
      await edit();
      await input().setValue('My own words');
      const { element } = input();
      reading('writing');
      newMessage(chatId);
      await settled();
      expectOnlyWords('My own words');

      reading('ready_order', data => {
        data.suggestion.id = 42;
      });
      await pass(2000);
      expectOnlyWords('My own words');
      expect(input().element).toBe(element);
      expect(card().text()).toContain('The customer wrote again.');
      expect(labels()).toEqual(['See new suggestion']);
      await click('See new suggestion');
      expect(replyBox).toHaveBeenCalledWith('My own words');
    });

    it('goes on saying why, also when the new summary is there', async () => {
      await edit();
      await input().setValue('My own words');
      refuse('notice_price_changed');
      reading('ready_order_summary_after_refusal');
      await click('Send and place order');
      const expectReason = () => {
        expectOnlyWords('My own words');
        expect(card().text()).toContain('No order was placed');
        expect(card().text()).toContain('Baby cot is now MVR 380 (was 350).');
        expect(card().text()).not.toContain('The customer wrote again.');
        expect(labels()).toEqual(['See new suggestion']);
      };
      expectReason();
      await pass(3000);
      expectReason();
      await click('See new suggestion');
      await settled();
      expect(view()).toBe('card');
      expect(
        wrapper.find('[data-testid="suggestion-warning"]').text()
      ).toContain('Baby cot is now MVR 380 (was 350).');
    });

    it('keeps no empty box when the words were deleted', async () => {
      await edit();
      await input().setValue('');
      refuse('notice_price_changed');
      reading('notice_price_changed');
      await click('Send and place order');
      expect(view()).toBe('notice');
      expect(
        wrapper.find('[data-testid="suggestion-warning"]').text()
      ).toContain('No order was placed and nothing was sent.');
    });

    it('offers to move no words when they were deleted', async () => {
      await edit();
      await input().setValue('');
      reading('none');
      newMessage(chatId, OUTGOING);
      await settled();
      expect(labels()).toEqual(['Dismiss']);
      await click('Dismiss');
      expect(replyBox).not.toHaveBeenCalled();
      expect(view()).toBe('none');
    });
  });

  it('choose their direction in Edit too, as the line about the yes does', async () => {
    await edit();
    [input(), wrapper.find('[data-testid="suggestion-said-yes"]')].forEach(
      item => expect(item.attributes('dir')).toBe('auto')
    );
  });

  it('are there again when the press was given back', async () => {
    await edit();
    await input().setValue('My own words');
    await click('Send and place order');
    expect(view()).toBe('placing');
    await pass(2000);
    expect(view()).toBe('edit');
    expect(input().element.value).toBe('My own words');
    expect(labels()).toEqual(['Cancel', 'Send and place order']);
  });

  it('stay in view while nobody can tell if the order was placed', async () => {
    await edit();
    await input().setValue('My own words');
    comvorSuggestions.press.mockRejectedValue(new Error('Network Error'));
    await click('Send and place order');
    expect(input().element.value).toBe('My own words');
    expect(card().text()).toContain("We can't tell if this was sent.");
    expect(labels()).toEqual(['Move to reply box', 'Try again']);
  });

  it('leave the warning behind when they were deleted and the press was lost', async () => {
    await edit();
    await input().setValue('');
    comvorSuggestions.press.mockRejectedValue(new Error('Network Error'));
    await click('Send and place order');
    expect(labels()).toEqual(['Close', 'Try again']);
    reading('none');
    await settled();
    await click('Try again');
    await settled();
    expect(card().text()).toContain("We can't tell if this was sent.");
    expect(labels()).toEqual(['Dismiss']);
  });

  it('are not hidden by the order of a colleague', async () => {
    await edit();
    await input().setValue('My own words');
    reading('sending_order', data => {
      data.suggestion.id = 42;
    });
    newMessage(chatId);
    await settled();
    expect(view()).toBe('edit');
    expect(input().element.value).toBe('My own words');
  });
});

describe('what a person scrolled to', () => {
  const body = () => wrapper.find('.overflow-y-auto').element;
  const scroll = () => {
    body().scrollTop = 120;
  };
  const answerWith = (name, id) =>
    reading(name, data => {
      data.suggestion.id = id;
    });

  it('is left for a new order that takes the place of the old one', async () => {
    await show('ready_order_with_words');
    scroll();
    const { element } = wrapper.find('.overflow-y-auto');
    answerWith('ready_order_with_words', 42);
    newMessage(chatId);
    await settled();
    expect(view()).toBe('card');
    expect(body()).toBe(element);
    expect(body().scrollTop).toBe(0);
  });

  it('is left after Edit and Cancel', async () => {
    await show('ready_order_with_words');
    await click('Edit');
    await settled();
    scroll();
    await click('Cancel');
    expect(view()).toBe('card');
    expect(body().scrollTop).toBe(0);
  });

  it('stays while the same card changes', async () => {
    await show('ready_order_summary');
    scroll();
    reading('ready_order_summary', data => {
      data.suggestion.based_on = 'something else';
    });
    newMessage(chatId);
    await settled();
    expect(body().scrollTop).toBe(120);

    reading('sending_order_summary');
    await click('Send');
    await pass(2000);
    expect(labels()).toContain('Sending…');
    expect(body().scrollTop).toBe(120);
  });

  it('stays in Edit, also when the next suggestion comes', async () => {
    await show('ready_order_with_words');
    await click('Edit');
    await settled();
    await input().setValue('My own words');
    scroll();
    answerWith('ready_order_with_words', 42);
    newMessage(chatId);
    await settled();
    expect(view()).toBe('edit');
    expect(body().scrollTop).toBe(120);

    await click('See new suggestion');
    await settled();
    expect(view()).toBe('card');
    expect(body().scrollTop).toBe(0);
  });

  it('stays in the note form, and is left for the card behind it', async () => {
    await show('ready_reply');
    await click('Edit');
    await settled();
    await input().setValue('My own words');
    reading('none');
    await click('Send');
    await pass(3000);
    comvorSuggestions.press.mockResolvedValue({
      data: fixture('reason_note_draft'),
    });
    await click('Missing info');
    await settled();
    await click('Review and save');
    await settled();
    scroll();
    answerWith('ready_order_with_words', 42);
    newMessage(chatId);
    await settled();
    expect(view()).toBe('form');
    expect(body().scrollTop).toBe(120);

    await click('Cancel');
    expect(view()).toBe('card');
    expect(body().scrollTop).toBe(0);
  });
});

describe('an order whose line about the yes ends out of view', () => {
  const PLACE = 'Send and place order';
  const SAID_YES = fixture('ready_order_with_words').suggestion.said_yes;
  let scrolledTo;
  // What the browser does when the end comes into view, or leaves it.
  const bring = isSeen => {
    isInView = isSeen;
    lookers.forEach(looker => looker.look());
  };
  const showNext = async (id, change = () => {}) => {
    reading('ready_order_with_words', data => {
      data.suggestion.id = id;
      change(data.suggestion);
    });
    newMessage(chatId);
    await settled();
  };
  const expectHeld = async (count = 0) => {
    await click(PLACE);
    expect(presses('send')).toHaveLength(count);
    expect(scrolledTo).toHaveLength(1);
    expect(wrapper.find('[data-testid="suggestion-said-yes"]').element).toBe(
      scrolledTo[0].parentElement
    );
    scrolledTo = [];
  };

  beforeEach(() => {
    isInView = false;
    scrolledTo = [];
    Element.prototype.scrollIntoView = function scrollIntoView() {
      scrolledTo.push(this);
      bring(true);
    };
  });
  afterEach(() => {
    delete Element.prototype.scrollIntoView;
  });

  it('is sent by the second press, the first one goes to the end', async () => {
    await show('ready_order_with_words');
    await expectHeld();
    expect(button(PLACE).attributes('aria-disabled')).toBe('true');
    expect(button(PLACE).element.disabled).toBe(false);
    // A double click is one press.
    await click(PLACE);
    expect(presses('send')).toHaveLength(0);

    await settled();
    expect(button(PLACE).attributes('aria-disabled')).toBe('false');
    await click(PLACE);
    expect(presses('send')).toHaveLength(1);
    expect(scrolledTo).toEqual([]);
  });

  it('is read out by the first press, and the focus stays on the button', async () => {
    await show('ready_order_with_words');
    button(PLACE).element.focus();
    await expectHeld();
    expect(news()).toBe(SAID_YES);
    expect(document.activeElement).toBe(button(PLACE).element);
    await settled();
    await click(PLACE);
    expect(news()).toBe('Placing the order…');
  });

  it('is sent by one press once the end was in view, also when it left again', async () => {
    await show('ready_order_with_words');
    bring(true);
    bring(false);
    await click(PLACE);
    expect(presses('send')).toHaveLength(1);
    expect(scrolledTo).toEqual([]);
  });

  it('starts again with a new suggestion, not with a change of the same', async () => {
    await show('ready_order_with_words');
    bring(true);
    bring(false);
    await showNext(42);
    await expectHeld();

    bring(false);
    await showNext(42, suggestion => {
      suggestion.based_on = 'something else';
    });
    await click(PLACE);
    expect(presses('send')).toHaveLength(1);
  });

  it('counts for Edit as well, and holds there too', async () => {
    await show('ready_order_with_words');
    await click('Edit');
    await settled();
    await input().setValue('My own words');
    await expectHeld();
    expect(view()).toBe('edit');
    expect(input().element.value).toBe('My own words');
    await settled();
    await click(PLACE);
    expect(presses('send')).toEqual([
      [chatId, 41, 'send', { text: 'My own words' }],
    ]);
    wrapper.unmount();

    comvorSuggestions.press.mockClear();
    store.commit('select', otherChatId);
    await show('ready_order_with_words');
    bring(true);
    bring(false);
    await click('Edit');
    await settled();
    await click(PLACE);
    expect(presses('send')).toHaveLength(1);
  });

  it('holds a line that got longer under the same id', async () => {
    await show('ready_order_with_words');
    bring(true);
    bring(false);
    await showNext(41, suggestion => {
      suggestion.said_yes += ' And: "stop please".';
    });
    await expectHeld();
    await settled();
    await click(PLACE);
    expect(presses('send')).toHaveLength(1);
  });

  it('looks again at a longer line that ends in view as well', async () => {
    await show('ready_order_with_words');
    bring(true);
    await showNext(41, suggestion => {
      suggestion.said_yes += ' And: "stop please".';
    });
    await click(PLACE);
    expect(presses('send')).toHaveLength(1);
    expect(scrolledTo).toEqual([]);
  });

  it('is held for almost a second', async () => {
    await show('ready_order_with_words');
    await expectHeld();
    await pass(700);
    expect(button(PLACE).attributes('aria-disabled')).toBe('true');
    await click(PLACE);
    expect(presses('send')).toHaveLength(0);
    await pass(300);
    await click(PLACE);
    expect(presses('send')).toHaveLength(1);
  });

  it('looks again for a new suggestion that ends in view as well', async () => {
    await show('ready_order_with_words');
    bring(true);
    await showNext(42);
    await click(PLACE);
    expect(presses('send')).toEqual([[chatId, 42, 'send', {}]]);
    expect(scrolledTo).toEqual([]);
  });

  it('does not count a late report about the line before', async () => {
    await show('ready_order_with_words');
    const [{ callback, element }] = [...lookers];
    await showNext(42);
    callback([{ target: element, intersectionRatio: 1 }]);
    await expectHeld();
  });

  it('can be sent when the end cannot be brought into view', async () => {
    await show('ready_order_with_words');
    Element.prototype.scrollIntoView = () => {};
    await click(PLACE);
    expect(presses('send')).toHaveLength(0);
    await settled();
    await click(PLACE);
    expect(presses('send')).toHaveLength(1);
  });

  it('shows all of it that fits, also from further down', async () => {
    await show('ready_order_with_words');
    await click('Edit');
    await settled();
    const body = wrapper.find('.overflow-y-auto').element;
    body.scrollTop = 120;
    let from;
    Element.prototype.scrollIntoView = () => {
      from = body.scrollTop;
    };
    await click(PLACE);
    expect(from).toBe(0);
  });

  it.each([
    ['an order without it', 'ready_order_with_words', PLACE],
    ['an order summary', 'ready_order_summary', 'Send'],
    ['a reply', 'ready_reply', 'Send'],
  ])('changes nothing for %s', async (_, name, label) => {
    await show(name, ({ suggestion }) => {
      delete suggestion.said_yes;
    });
    await click(label);
    expect(presses('send')).toHaveLength(1);
    expect(scrolledTo).toEqual([]);
  });

  it('does not go there for a press that could not be sent anyway', async () => {
    await show('ready_order_with_words');
    comvorSuggestions.read.mockReturnValue(later().wait);
    newMessage(chatId);
    await settled();
    await click(PLACE);
    expect(scrolledTo).toEqual([]);
    expect(presses('send')).toHaveLength(0);
  });
});

// The code says how a notice looks, the message says what happened: an order can
// be placed although the code is "action_failed".
describe('a notice about an order', () => {
  const PLACE = 'Send and place order';
  const LINES = [
    'notice_action_failed_order_maybe_told',
    'notice_action_failed_order_placed',
    'notice_action_failed_payment_changed',
  ];
  const BOXES = [
    'notice_ewity_refused_other_system',
    'notice_ewity_unknown_other_system',
  ];
  const ALL = [...LINES, ...BOXES];
  const said = name => {
    const { title, message: text } = fixture(name).notice;
    return [title, text].filter(Boolean).join(' ');
  };
  // What stands around it, without the spaces.
  const own = name =>
    card()
      .text()
      .replace(/\s+/g, ' ')
      .replace(said(name), '|')
      .replace(/\s/g, '');
  // Nothing of the dashboard's own beside what comvor-api said.
  const expectOnlySaid = name => {
    expect(view()).toBe('notice');
    expect(own(name)).toBe(
      BOXES.includes(name) ? 'Comvorsuggestion|Dismiss' : '|Dismiss'
    );
    expect(news()).toBe(said(name));
    expect(labels()).toEqual(['Dismiss']);
  };
  const typeWords = async () => {
    await show('ready_order_with_words');
    await click('Edit');
    await settled();
    await input().setValue('My own words');
  };
  const expectSaidBesideWords = name => {
    expect(view()).toBe('edit');
    expect(input().element.value).toBe('My own words');
    expect(own(name)).toMatch(
      /^Comvorsuggestion\|(Movetoreplybox|Seenewsuggestion)$/
    );
    expect(news()).toBe(said(name));
    expect(button(PLACE)).toBeUndefined();
  };

  it.each(ALL)('%s says only what comvor-api says', async name => {
    await show(name);
    expectOnlySaid(name);
  });

  it.each(ALL)('%s ends a press, at once or later', async name => {
    await show('ready_order_with_words');
    comvorSuggestions.press.mockRejectedValueOnce(failure(409, fixture(name)));
    await click(PLACE);
    expectOnlySaid(name);
    wrapper.unmount();

    store.commit('select', otherChatId);
    await show('ready_order_with_words');
    await click(PLACE);
    reading(name);
    await pass(2000);
    expectOnlySaid(name);
  });

  it.each(ALL)('%s tells what a lost press came to', async name => {
    await show('ready_order_with_words');
    comvorSuggestions.press.mockRejectedValueOnce(new Error('Network Error'));
    reading(name);
    await click(PLACE);
    await settled();
    await click('Try again');
    await settled();
    expectOnlySaid(name);
  });

  it.each(ALL)('%s stands beside typed words, whatever comes', async name => {
    await typeWords();
    reading(name);
    await click(PLACE);
    await pass(2000);
    expectSaidBesideWords(name);

    // comvor-api names a press for ten minutes, an edit can stay open longer.
    reading('none');
    await setTab('visible');
    await settled();
    expectSaidBesideWords(name);
    reading('writing');
    newMessage(chatId);
    await settled();
    expectSaidBesideWords(name);
    reading('ready_reply', data => {
      data.suggestion.id = 42;
    });
    await pass(2000);
    expectSaidBesideWords(name);
    reading('unknown_state');
    newMessage(chatId);
    await settled();
    expectSaidBesideWords(name);
  });

  it('is told anew when comvor-api says something else about it', async () => {
    await typeWords();
    reading('notice_ewity_unknown_other_system');
    await click(PLACE);
    await pass(2000);
    reading('notice_action_failed_order_placed');
    await setTab('visible');
    await settled();
    expectSaidBesideWords('notice_action_failed_order_placed');
  });

  it('without a word asks for an update, beside typed words too', async () => {
    await typeWords();
    reading('notice_action_failed_order_placed', data => {
      data.notice.message = '';
    });
    await click(PLACE);
    await pass(2000);
    expect(card().text()).toContain('needs a newer version');
  });

  it('about another suggestion says nothing about the words', async () => {
    await typeWords();
    reading('notice_action_failed_order_placed', data => {
      data.notice.suggestion_id = 40;
    });
    newMessage(chatId);
    await settled();
    expect(card().text()).not.toContain('was placed');
    expect(card().text()).toContain('The customer wrote again.');
  });
});

// The person pressed, the order was placed, its message got lost, and the
// customer has already written again. They tell the customer first, then dismiss
// the line: it stays while they type, edit and send.
describe('what became of a press, beside what came after it', () => {
  const PLACE = 'Send and place order';
  const PLACED = 'notice_action_failed_order_placed';
  const TEXT = fixture(PLACED).notice.message;
  const told = () => wrapper.find('[data-testid="suggestion-told"]');
  const answers = (state, name = PLACED, edit = () => {}) =>
    reading(state, data => {
      data.notice = fixture(name).notice;
      if (data.suggestion) data.suggestion.id = 42;
      edit(data);
    });
  const pressThen = async (...next) => {
    await show('ready_order_with_words');
    await click(PLACE);
    answers(...next);
    await pass(2000);
    await settled();
  };
  const dismissTold = async () => {
    await told().find('button').trigger('click');
    await flushPromises();
  };
  const next = [
    ['writing', 'writing'],
    ['ready_reply', 'card'],
    ['ready_order_with_words', 'card'],
    ['sending_order', 'placing'],
  ];

  it('is the line with Dismiss when nothing came after it', async () => {
    await pressThen('none');
    expect(view()).toBe('notice');
    expect(card().text()).toContain(TEXT);
    expect(told().exists()).toBe(false);
    expect(news()).toBe(TEXT);
    await click('Dismiss');
    expect(view()).toBe('none');
    expect(comvorSuggestions.press).toHaveBeenCalledTimes(1);
  });

  it.each(next)('stands above %s', async (state, shown) => {
    await pressThen(state);
    expect(view()).toBe(shown);
    expect(card().text()).not.toContain(TEXT);
    expect(told().text()).toContain(TEXT);
    expect(told().element.nextElementSibling).toBe(card().element);

    await dismissTold();
    await settled();
    expect(told().exists()).toBe(false);
    expect(view()).toBe(shown);
    expect(comvorSuggestions.press).toHaveBeenCalledTimes(1);
  });

  it.each([
    'notice_action_failed',
    'notice_action_failed_order_maybe_told',
    'notice_action_failed_payment_changed',
  ])('shows the message of %s', async name => {
    await pressThen('ready_reply', name);
    expect(told().text()).toContain(fixture(name).notice.message);
  });

  it.each([
    'notice_customer_wrote_again',
    'notice_already_answered',
    'notice_mode_changed',
    'notice_window_closed',
    'notice_no_answer',
  ])('leaves out %s, as before', async name => {
    const about = data => {
      data.notice.suggestion_id = 41;
    };
    await pressThen('ready_reply', name, about);
    expect(told().exists()).toBe(false);
    answers('writing', name, about);
    newMessage(chatId);
    await settled();
    expect(told().exists()).toBe(false);
    answers('none', name, about);
    newMessage(chatId);
    await settled();
    expect(view()).toBe('none');
  });

  it.each(['none', 'writing', 'ready_reply'])(
    'is only for the person who pressed, in %s',
    async state => {
      answers(state);
      await mountCard();
      await settled();
      expect(wrapper.text()).not.toContain(TEXT);
    }
  );

  it('leaves the new suggestion usable', async () => {
    await pressThen('ready_reply');
    expect(
      card()
        .findAll('button')
        .map(item => item.text())
        .filter(Boolean)
    ).toEqual(['Dismiss', 'Edit', 'Send']);
    await click('Edit');
    await settled();
    expect(told().text()).toContain(TEXT);
    await input().setValue('Your order is placed.');
    await click('Send');
    expect(presses('send')[1]).toEqual([
      chatId,
      42,
      'send',
      { text: 'Your order is placed.' },
    ]);
    expect(told().text()).toContain(TEXT);
  });

  it('stays when the new suggestion is dismissed', async () => {
    await pressThen('ready_reply');
    comvorSuggestions.press.mockResolvedValue({ data: '' });
    comvorSuggestions.read.mockReturnValue(later().wait);
    await card()
      .findAll('button')
      .find(item => item.text() === 'Dismiss')
      .trigger('click');
    await flushPromises();
    expect(presses('dismiss')).toEqual([[chatId, 42, 'dismiss', undefined]]);
    expect(view()).toBe('reason');
    expect(told().text()).toContain(TEXT);
  });

  it('stays while the person writes to the customer', async () => {
    await pressThen('ready_reply');
    writeOwn('Your order is placed');
    await settled();
    expect(view()).toBe('folded');
    expect(told().text()).toContain(TEXT);
  });

  it('is not said twice beside the words of that press', async () => {
    await show('ready_order_with_words');
    await click('Edit');
    await settled();
    await input().setValue('My own words');
    await click(PLACE);
    answers('writing');
    await pass(2000);
    await settled();
    expect(view()).toBe('edit');
    expect(card().text()).toContain(TEXT);
    expect(told().exists()).toBe(false);
    await click('See new suggestion');
    await settled();
    expect(told().text()).toContain(TEXT);
  });

  it('is there again after another chat, and after a reload', async () => {
    await pressThen('writing');
    store.commit('select', otherChatId);
    reading('none');
    await settled();
    expect(wrapper.text()).toBe('');
    answers('ready_reply');
    store.commit('select', chatId);
    await settled();
    expect(told().text()).toContain(TEXT);
    wrapper.unmount();

    vi.resetModules();
    const { default: Reloaded } = await import('../ComvorSuggestionCard.vue');
    const { default: api } = await import('dashboard/api/comvorSuggestions');
    api.read.mockImplementation(async () =>
      answer('ready_reply', data => {
        data.notice = fixture(PLACED).notice;
        data.suggestion.id = 42;
      })
    );
    wrapper = mount(Reloaded, {
      attachTo: document.body,
      global: { plugins: [store] },
    });
    await settled();
    expect(told().text()).toContain(TEXT);
  });

  it('is not for the next person who logs in', async () => {
    await pressThen('ready_reply');
    emitter.emit(CHATWOOT_RESET);
    wrapper.unmount();
    await mountCard();
    await settled();
    expect(view()).toBe('card');
    expect(told().exists()).toBe(false);
  });

  it('stays hidden once it was dismissed', async () => {
    await pressThen('writing');
    await dismissTold();
    answers('ready_reply');
    await pass(3000);
    expect(view()).toBe('card');
    expect(told().exists()).toBe(false);
    answers('none');
    newMessage(chatId);
    await settled();
    expect(view()).toBe('none');
  });

  it('is read out once, before the new suggestion', async () => {
    await pressThen('ready_reply');
    expect(news()).toBe(`${TEXT} New Comvor suggestion.`);
    wrapper.unmount();

    store.commit('select', otherChatId);
    await pressThen('writing');
    expect(news()).toBe(TEXT);
    answers('ready_reply');
    await pass(3000);
    expect(news()).toBe('New Comvor suggestion.');
    await click('Send');
    expect(news()).toBe('Sending…');
    expect(told().find('button').attributes('aria-describedby')).toBe(
      told().find('[dir="auto"]').attributes('id')
    );
  });

  it('is not read out again when it was the only line before', async () => {
    await pressThen('none');
    expect(news()).toBe(TEXT);
    answers('ready_reply');
    newMessage(chatId);
    await settled();
    expect(told().exists()).toBe(true);
    expect(news()).toBe('New Comvor suggestion.');
  });

  it('is not read out again when it stands alone after the card', async () => {
    await pressThen('ready_reply');
    comvorSuggestions.press.mockResolvedValue({ data: '' });
    answers('none');
    await card()
      .findAll('button')
      .find(item => item.text() === 'Dismiss')
      .trigger('click');
    await settled();
    const said = news();
    expect(said).toContain('Dismissed.');
    await pass(31000);
    expect(view()).toBe('notice');
    expect(news()).toBe(said);
  });

  it('says nothing new when it is dismissed, and keeps the focus in the card', async () => {
    await pressThen('ready_reply');
    const said = [];
    const observer = new MutationObserver(() => said.push(news()));
    observer.observe(wrapper.find('[data-testid="suggestion-news"]').element, {
      childList: true,
      characterData: true,
      subtree: true,
    });
    told().find('button').element.focus();
    await dismissTold();
    expect(document.activeElement).toBe(wrapper.element);
    // The second click of a double click presses nothing.
    await click('Send');
    expect(presses('send')).toHaveLength(1);
    await settled();
    observer.disconnect();
    expect(said).toEqual([]);
  });

  // A phone. The card and the reply box do not fit below the line: the text of
  // the card would get no room, with a Send below it.
  describe('in a short window', () => {
    const { matchMedia } = window;
    let matching;
    beforeEach(() => {
      matching = '(max-height: 720px)';
      window.matchMedia = vi.fn(query => ({
        matches: query === matching,
        media: query,
        addEventListener: () => {},
        removeEventListener: () => {},
      }));
    });
    afterEach(() => {
      window.matchMedia = matchMedia;
      document.body.innerHTML = '';
    });
    const showIn = async () => {
      await pressThen('ready_reply');
      const pane = document.createElement('div');
      document.body.append(pane);
      vi.spyOn(pane, 'clientHeight', 'get').mockReturnValue(547);
      wrapper.unmount();
      wrapper = mount(ComvorSuggestionCard, {
        attachTo: pane,
        global: { plugins: [store] },
      });
      const replyBoxElement = document.createElement('div');
      vi.spyOn(replyBoxElement, 'getBoundingClientRect').mockReturnValue({
        bottom: 600,
      });
      wrapper.element.after(replyBoxElement);
      await settled();
    };
    const isScrolling = () => 'data-comvor-tall' in card().attributes();
    const isRoomKept = () =>
      wrapper.classes().includes('shrink-0') &&
      card().classes().includes('max-h-[48dvh]') &&
      wrapper
        .find('.overflow-y-auto')
        .element.parentElement.classList.contains('min-h-20');

    it('keeps room for the text of the card, and scrolls with the reply box', async () => {
      await showIn();
      expect(isRoomKept()).toBe(true);
      expect(isScrolling()).toBe(true);
      await dismissTold();
      await settled();
      expect(isRoomKept()).toBe(false);
      expect(isScrolling()).toBe(false);
    });

    it('changes nothing in a higher window', async () => {
      matching = '';
      await showIn();
      expect(isRoomKept()).toBe(false);
      expect(isScrolling()).toBe(false);
    });

    it('leaves the room to the emoji menu in a very low one', async () => {
      matching = '(max-height: 560px)';
      await showIn();
      expect(told().exists()).toBe(true);
      const menu = document.createElement('div');
      menu.className = 'emoji-dialog';
      wrapper.element.parentElement.append(menu);
      await settled();
      expect(told().exists()).toBe(false);
      menu.remove();
      await settled();
      expect(told().exists()).toBe(true);
    });
  });

  it('leaves the new order at its top, and its line about the yes to be read', async () => {
    const scrolledTo = [];
    Element.prototype.scrollIntoView = function scrollIntoView() {
      scrolledTo.push(this);
    };
    await show('ready_order_with_words');
    await click(PLACE);
    isInView = false;
    answers('ready_order_with_words');
    await pass(2000);
    await settled();
    expect(wrapper.find('.overflow-y-auto').element.scrollTop).toBe(0);
    await click(PLACE);
    expect(presses('send')).toHaveLength(1);
    expect(scrolledTo).toHaveLength(1);
    await settled();
    await click(PLACE);
    expect(presses('send')[1][1]).toBe(42);
    delete Element.prototype.scrollIntoView;
  });

  // comvor-api names only the last press that ended, and for ten minutes.
  describe('until it is dismissed', () => {
    const refused = (name, id = 42) => {
      const data = fixture(name);
      data.notice.suggestion_id = id;
      return failure(409, data);
    };
    const lines = () =>
      wrapper
        .findAll('[data-testid="suggestion-told"]')
        .map(item => item.find('[dir="auto"]').text());
    const goOn = async state => {
      reading(state, data => {
        if (data.suggestion) data.suggestion.id = 43;
      });
      newMessage(chatId);
      await settled();
    };

    it('stands above the refusal of the next press', async () => {
      await pressThen('ready_order_with_words');
      comvorSuggestions.press.mockRejectedValueOnce(
        refused('notice_price_changed')
      );
      reading('notice_price_changed', data => {
        data.notice.suggestion_id = 42;
      });
      await click(PLACE);
      await settled();
      expect(lines()).toEqual([TEXT]);
      expect(view()).toBe('notice');
      expect(card().text()).toContain('No order was placed');
      expect(card().text()).not.toContain(TEXT);

      await card().find('button').trigger('click');
      await settled();
      expect(card().text()).toContain(TEXT);
      expect(lines()).toEqual([]);
    });

    it('stays when the next press was sent, which is said', async () => {
      await pressThen('ready_reply');
      reading('none');
      await click('Send');
      await pass(2000);
      expect(view()).toBe('notice');
      expect(card().text()).toContain(TEXT);
      expect(news()).toBe('Sent.');
      await goOn('ready_reply');
      expect(lines()).toEqual([TEXT]);
    });

    it('stands with a second one, the newest at the bottom', async () => {
      const second = fixture('notice_action_failed_order_maybe_told').notice;
      await pressThen('ready_order_with_words');
      reading('notice_action_failed_order_maybe_told', data => {
        data.notice.suggestion_id = 42;
      });
      await click(PLACE);
      await pass(2000);
      await settled();
      expect([...lines(), card().text()]).toEqual([
        TEXT,
        expect.stringContaining(second.message),
      ]);
      expect(news()).toBe(second.message);
      await goOn('ready_reply');
      expect(lines()).toEqual([TEXT, second.message]);

      await wrapper
        .findAll('[data-testid="suggestion-told"]')[1]
        .find('button')
        .trigger('click');
      await settled();
      expect(lines()).toEqual([TEXT]);
      expect(view()).toBe('card');
    });

    // "Nothing was sent" is over with a press that was sent, or the person
    // answers twice. An api without the field does not say that it was placed.
    describe('only when an order was placed', () => {
      const PAYMENT = 'notice_action_failed_payment_changed';
      const FAILED = 'notice_action_failed';
      const unplaced = data => {
        delete data.notice.order_placed;
      };

      it.each([
        ['ready_order_with_words', PLACE, PAYMENT],
        ['ready_reply', 'Send', FAILED],
        ['ready_reply', 'Send', PLACED],
      ])(
        'goes when %s was sent with %s after %s',
        async (state, label, name) => {
          const { message: text } = fixture(name).notice;
          await pressThen(state, name, unplaced);
          expect(lines()).toEqual([text]);
          await click(label);
          await pass(1000);
          expect(lines()).toEqual([text]);
          reading('none');
          await pass(1000);
          expect(view()).toBe('none');
          expect(lines()).toEqual([]);
          expect(news()).toBe('Sent.');
          await goOn('ready_reply');
          expect(lines()).toEqual([]);
        }
      );

      it('goes when the next press was refused', async () => {
        await pressThen('ready_order_with_words', PAYMENT);
        reading('notice_price_changed', data => {
          data.notice.suggestion_id = 42;
        });
        await click(PLACE);
        await pass(2000);
        expect(card().text()).toContain('No order was placed');
        expect(lines()).toEqual([]);
      });

      it('stays while reads fail, but not in a chat that is opened again', async () => {
        const { message: text } = fixture(FAILED).notice;
        await pressThen('ready_reply', FAILED);
        comvorSuggestions.read.mockRejectedValue(failure(503));
        newMessage(chatId);
        await pass(20000);
        expect(lines()).toEqual([text]);
        store.commit('select', otherChatId);
        await settled();
        store.commit('select', chatId);
        await settled();
        expect(wrapper.text()).not.toContain(text);
      });
    });

    // Beside a Send that may have gone out, "nothing was sent" about the one
    // before it makes a person answer twice.
    describe('and the connection drops at the next Send', () => {
      const FAILED = 'notice_action_failed';
      const NOTHING = fixture(FAILED).notice.message;
      const lost = Object.assign(new Error('lost'), { response: undefined });
      const dropped = async ({
        name = FAILED,
        words,
        isAccepted,
        edit,
      } = {}) => {
        await pressThen('ready_reply', name, edit);
        expect(lines()).toEqual([fixture(name).notice.message]);
        if (words) {
          await click('Edit');
          await settled();
          await input().setValue(words);
        }
        if (!isAccepted) comvorSuggestions.press.mockRejectedValueOnce(lost);
        comvorSuggestions.read.mockRejectedValue(lost);
        await click('Send');
        await pass(30000);
        expect(presses('send')).toHaveLength(2);
      };

      it.each([true, false])(
        'is gone, accepted before that: %s',
        async isAccepted => {
          await dropped({ isAccepted });
          expect(view()).toBe('failed');
          expect(wrapper.text()).not.toContain(NOTHING);
          reading('none');
          await click('Try again');
          await settled();
          expect(wrapper.text()).not.toContain(NOTHING);
        }
      );

      it('is there again when comvor-api never got the Send', async () => {
        await dropped();
        answers('ready_reply', FAILED);
        await click('Try again');
        await settled();
        expect(view()).toBe('card');
        expect(lines()).toEqual([NOTHING]);
      });

      it('is gone in Edit, and stays so when the edit is left', async () => {
        await dropped({ words: 'My own words' });
        expect(view()).toBe('edit');
        expect(wrapper.text()).not.toContain(NOTHING);
        await click('Move to reply box');
        await settled();
        expect(view()).toBe('unsure');
        expect(wrapper.text()).not.toContain(NOTHING);
        await click('Dismiss');
        await settled();
        expect(wrapper.text()).not.toContain(NOTHING);
      });

      it('is gone when the chat cannot be read any more', async () => {
        await pressThen('ready_reply', FAILED);
        await click('Edit');
        await settled();
        await input().setValue('My own words');
        comvorSuggestions.read.mockRejectedValue(failure(404));
        await click('Send');
        await pass(2000);
        expect(view()).toBe('edit');
        expect(wrapper.text()).not.toContain(NOTHING);
      });

      it('is not added again by an answer that leaves the doubt', async () => {
        await pressThen('ready_reply', FAILED);
        comvorSuggestions.press.mockRejectedValueOnce(lost);
        answers('none', FAILED);
        await click('Send');
        await click('Try again');
        await settled();
        expect(view()).toBe('unsure');
        expect(wrapper.text()).not.toContain(NOTHING);
      });

      it('stays when an order was placed', async () => {
        await dropped({ name: PLACED });
        expect(view()).toBe('failed');
        expect(lines()).toEqual([TEXT]);
      });

      it('stays when it is about the same suggestion', async () => {
        const edit = data => {
          data.suggestion.id = 41;
        };
        await dropped({ edit });
        expect(lines()).toEqual([NOTHING]);
      });
    });

    it('takes over what comvor-api says later about the same press', async () => {
      const changed = 'notice_action_failed_order_maybe_told';
      await pressThen('writing');
      answers('ready_reply', changed);
      await pass(2000);
      await settled();
      expect(lines()).toEqual([fixture(changed).notice.message]);
    });

    it.each(['none', PLACED])('stays when reads fail after %s', async state => {
      await pressThen(state);
      comvorSuggestions.read.mockRejectedValue(failure(503));
      newMessage(chatId);
      await pass(20000);
      expect([...lines(), card().text()].join()).toContain(TEXT);
      await click('Dismiss');
      expect(lines()).toEqual([]);
      expect(card().exists() ? card().text() : '').not.toContain(TEXT);
    });

    it('stands above a failed read, also in Edit', async () => {
      await pressThen('ready_reply');
      comvorSuggestions.read.mockRejectedValue(failure(503));
      await click('Edit');
      await settled();
      await input().setValue('My own words');
      newMessage(chatId);
      await pass(20000);
      expect(card().text()).toContain("Couldn't reach Comvor.");
      expect(lines()).toEqual([TEXT]);
    });

    it('is there in a chat that is opened again, whatever the read says', async () => {
      await pressThen('writing');
      store.commit('select', otherChatId);
      reading('none');
      await pass(700000);
      expect(wrapper.text()).toBe('');
      comvorSuggestions.read.mockRejectedValue(failure(503));
      store.commit('select', chatId);
      await settled();
      expect(card().text()).toContain(TEXT);
      expect(view()).toBe('notice');
    });

    it('is over after a day', async () => {
      await pressThen('writing');
      store.commit('select', otherChatId);
      reading('none');
      await pass(24 * 60 * 60 * 1000);
      store.commit('select', chatId);
      await settled();
      expect(wrapper.text()).toBe('');
    });

    it('is not hidden by an earlier Dismiss of something else', async () => {
      await show('unknown_kind', data => {
        data.suggestion.id = 41;
      });
      await click('Dismiss');
      wrapper.unmount();
      await pressThen('none');
      expect(card().text()).toContain(TEXT);
    });

    it('comes back beside the typed words after a 404', async () => {
      await show('ready_order_with_words');
      await click('Edit');
      await settled();
      await input().setValue('My own words');
      await click(PLACE);
      reading(PLACED);
      await pass(2000);
      comvorSuggestions.read.mockRejectedValueOnce(failure(404));
      newMessage(chatId);
      await settled();
      expect(card().text()).toContain("Couldn't reach Comvor.");
      expect(lines()).toEqual([TEXT]);
      await pass(300000);
      reading(PLACED);
      newMessage(chatId);
      await settled();
      expect(card().text()).toContain(TEXT);
      expect(card().text()).not.toContain("Couldn't reach Comvor.");
      expect(lines()).toEqual([]);
    });

    it('is not drawn for a card that was given back and dismissed', async () => {
      await show('ready_order_with_words');
      await click(PLACE);
      await pass(2000);
      await settled();
      expect(view()).toBe('card');
      comvorSuggestions.press.mockResolvedValue({ data: '' });
      answers('none', 'notice_action_failed');
      await click('Dismiss');
      await settled();
      expect(view()).toBe('reason');
      expect(lines()).toEqual([]);
      await pass(31000);
      expect(view()).toBe('none');
    });

    it('is not for another person in the same tab', async () => {
      const users = JSON.parse(sessionStorage.getItem('comvorPresses') || '[]');
      await pressThen('writing');
      const [key] = JSON.parse(sessionStorage.getItem('comvorPresses')).filter(
        item => !users.includes(item)
      );
      expect(key).toBe(`1:${accountId}:41`);
    });

    it('gives way to a customer who wrote after the window had closed', async () => {
      await show('ready_reply');
      await click('Edit');
      await settled();
      await input().setValue('My own words');
      comvorSuggestions.press.mockRejectedValueOnce(
        refused('notice_window_closed', 41)
      );
      reading('notice_window_closed', data => {
        data.notice.suggestion_id = 41;
      });
      await click('Send');
      await settled();
      expect(card().text()).toContain('24 hours');
      await goOn('ready_reply');
      expect(card().text()).toContain('The customer wrote again.');
      expect(card().text()).not.toContain('24 hours');
    });

    it('does not stop Send when the storage is full', async () => {
      await show('ready_reply');
      vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
        throw new Error('QuotaExceededError');
      });
      await click('Send');
      expect(presses('send')).toHaveLength(1);
    });

    it('does not stop a Dismiss either', async () => {
      await show('ready_order_with_words');
      await click(PLACE);
      await pass(2000);
      await settled();
      comvorSuggestions.press.mockResolvedValue({ data: '' });
      vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
        throw new Error('QuotaExceededError');
      });
      answers('none', 'notice_action_failed');
      await click('Dismiss');
      await settled();
      expect(view()).toBe('reason');
      expect(lines()).toEqual([]);
    });

    it('has room for the card below two lines on a higher phone', async () => {
      const { matchMedia } = window;
      window.matchMedia = vi.fn(query => ({
        matches: query === '(max-height: 860px)',
        media: query,
        addEventListener: () => {},
        removeEventListener: () => {},
      }));
      await pressThen('ready_order_with_words');
      expect(wrapper.classes()).not.toContain('shrink-0');
      reading('ready_reply', data => {
        data.notice = fixture(PLACED).notice;
        data.notice.suggestion_id = 42;
        data.suggestion.id = 43;
      });
      await click(PLACE);
      await pass(2000);
      await settled();
      expect(lines()).toHaveLength(2);
      expect(wrapper.classes()).toContain('shrink-0');
      window.matchMedia = matchMedia;
    });
  });
});

describe('a customer who answers with a button', () => {
  const OPTIONS = [{ title: 'Confirm order', value: 'confirm' }];
  const question = (id, submitted) => ({
    ...message(OUTGOING, id),
    content_type: 'input_select',
    content_attributes: { items: OPTIONS, submitted_values: submitted },
  });
  const put = messages => store.commit('chat', { id: chatId, messages });
  // As Chatwoot does: the message with the buttons is replaced, and nothing else
  // of the chat changes.
  const tap = id =>
    put(
      store.state.chats[chatId].messages.map(item =>
        item.id === id ? question(id, OPTIONS) : item
      )
    );
  const showAsked = async (name = 'none') => {
    put([message(), question(5001)]);
    await show(name);
    await pass(60000);
  };

  it('is seen: the card is read again, without a new message', async () => {
    await showAsked();
    reading('ready_order');
    tap(5001);
    await settled();
    expect(view()).toBe('card');
    expect(labels()).toContain('Send and place order');
  });

  // Chatwoot tells the browser first. comvor-api cannot say that it has not
  // heard of a tap yet, as it does for a message.
  it('is asked about for 15 seconds, until comvor-api knows of it', async () => {
    await showAsked();
    const before = reads();
    tap(5001);
    await pass(0);
    expect(reads()).toBe(before);
    await settled();
    expect(reads()).toBe(before + 1);
    await pass(3000);
    expect(reads()).toBe(before + 2);
    reading('writing');
    await pass(3000);
    expect(view()).toBe('writing');
    reading('ready_order');
    await pass(2000);
    expect(view()).toBe('card');
  });

  it('is not asked about for longer', async () => {
    await showAsked();
    const before = reads();
    tap(5001);
    await pass(10 * 60000);
    expect(reads() - before).toBeLessThanOrEqual(6);
  });

  it('is asked about again when the first read fails, as for a new message', async () => {
    await showAsked();
    await pass(11 * 60000);
    comvorSuggestions.read.mockRejectedValueOnce(failure(503));
    tap(5001);
    await settled();
    const before = reads();
    reading('ready_order');
    await pass(3000);
    expect(reads()).toBe(before + 1);
    expect(view()).toBe('card');
  });

  it('is no news any more once a read was answered', async () => {
    await showAsked('ready_reply');
    tap(5001);
    await pass(60000);
    comvorSuggestions.read.mockRejectedValue(failure(503));
    const before = reads();
    store.commit('chat', { id: chatId, updated_at: 2 });
    await pass(60000);
    expect(reads() - before).toBe(2);
  });

  it('is asked about when a wait that comvor-api asked for is over', async () => {
    await showAsked('ready_reply');
    comvorSuggestions.press.mockRejectedValueOnce(askToWait(40));
    await click('Dismiss');
    const before = reads();
    tap(5001);
    await pass(30000);
    expect(reads()).toBe(before);
    reading('ready_order');
    await pass(12000);
    expect(labels()).toContain('Send and place order');
  });

  it('counts once: an old answer in the history is no news', async () => {
    put([message(INCOMING, 6000)]);
    await show('none');
    const before = reads();
    put([question(5001, OPTIONS), message(INCOMING, 6000)]);
    await pass(60000);
    expect(reads()).toBe(before);
  });

  it('is not mixed up with a question that is only sent', async () => {
    put([message(INCOMING, 6000)]);
    await show('none');
    const before = reads();
    put([message(INCOMING, 6000), question(6001)]);
    await pass(60000);
    expect(reads()).toBe(before + 1);
  });

  it('is not asked about in another chat', async () => {
    await showAsked();
    tap(5001);
    store.commit('select', otherChatId);
    await settled();
    const before = reads();
    await pass(60000);
    expect(reads()).toBe(before);
  });
});

describe('an order that takes long', () => {
  const SLOW =
    "This is taking longer than usual. Please don't place the order yourself.";
  const PLACING = 'Placing the order…';
  const place = async () => {
    await show('ready_order');
    reading('sending_order');
    await click('Send and place order');
  };

  it('gets a second line after a minute', async () => {
    await place();
    await pass(59000);
    expect(card().text()).toBe(PLACING);
    expect(news()).toBe(PLACING);
    await pass(1500);
    expect(card().text()).toContain(PLACING);
    expect(wrapper.find('[data-testid="suggestion-more"]').text()).toBe(SLOW);
    expect(news()).toBe(SLOW);
    expect(labels()).toEqual([]);
  });

  it('says so until the card ends, and is followed that long', async () => {
    await place();
    await pass(7 * 60000);
    expect(view()).toBe('placing');
    expect(card().text()).toContain(SLOW);
    reading('none');
    await pass(10000);
    expect(view()).toBe('none');
    expect(news()).toBe('Sent.');
  });

  describe('is read every two seconds at first, then every ten', () => {
    const readsIn = async time => {
      const before = reads();
      await pass(time);
      return reads() - before;
    };

    it.each([
      ['of this person', place],
      ['of a colleague', () => show('sending_order')],
      [
        'in a chat that was left',
        async () => {
          await place();
          reading('sending_order', data => {
            if (comvorSuggestions.read.mock.lastCall[0] === otherChatId) {
              Object.assign(data, { state: 'none', poll_after_ms: null });
            }
          });
          store.commit('select', otherChatId);
          await settled();
        },
      ],
    ])('%s', async (_, start) => {
      await start();
      await pass(4000);
      expect(await readsIn(60000)).toBe(30);
      await pass(30000);
      expect(await readsIn(60000)).toBe(6);
      expect(await readsIn(5 * 60000)).toBe(30);
    });
  });

  // comvor-api ends its card after eighteen minutes at the latest.
  it('is followed for twenty minutes, and not forever', async () => {
    await place();
    await pass(19.5 * 60000);
    expect(view()).toBe('placing');
    expect(card().text()).toContain(SLOW);
    await pass(60000);
    expect(view()).toBe('failed');
    expect(card().text()).not.toContain(SLOW);
  });

  it('only for an order: another Send is given up as before', async () => {
    await show('ready_reply');
    reading('sending');
    await click('Send');
    await pass(80000);
    expect(wrapper.text()).not.toContain(SLOW);
    await pass(20000);
    expect(view()).toBe('failed');
  });

  it('counts from when this device first saw it', async () => {
    await show('sending_order');
    await pass(30000);
    store.commit('select', otherChatId);
    await pass(20000);
    store.commit('select', chatId);
    await settled();
    expect(card().text()).toBe(PLACING);
    await pass(10000);
    expect(card().text()).toContain(SLOW);
  });

  it('says it at once when the page was loaded again', async () => {
    await show('sending_order');
    await pass(61000);
    wrapper.unmount();
    vi.resetModules();
    const { default: Fresh } = await import('../ComvorSuggestionCard.vue');
    wrapper = mount(Fresh, { global: { plugins: [store] } });
    await settled();
    expect(card().text()).toContain(SLOW);
  });

  it('starts over for a press after this one was given back', async () => {
    await place();
    await pass(61000);
    expect(card().text()).toContain(SLOW);
    reading('ready_order');
    await pass(2000);
    await settled();
    expect(view()).toBe('card');
    reading('sending_order');
    await click('Send and place order');
    await pass(30000);
    expect(card().text()).toBe(PLACING);
    await pass(31000);
    expect(card().text()).toContain(SLOW);
  });

  it('starts over for another order that follows at once', async () => {
    await show('sending_order');
    await pass(61000);
    expect(card().text()).toContain(SLOW);
    reading('sending_order', data => {
      data.suggestion.id = 42;
    });
    await pass(2000);
    expect(view()).toBe('placing');
    expect(card().text()).toBe(PLACING);
    await pass(61000);
    expect(card().text()).toContain(SLOW);
  });

  it('does not get the line of the chat before it', async () => {
    await show('sending_order');
    await pass(30000);
    comvorSuggestions.read.mockImplementation(async id =>
      answer('sending_order', data => {
        data.suggestion.id = id === chatId ? 41 : 42;
      })
    );
    store.commit('select', otherChatId);
    await settled();
    await pass(35000);
    expect(card().text()).toBe(PLACING);
    await pass(30000);
    expect(card().text()).toContain(SLOW);
  });

  it('is forgotten at log-out', async () => {
    await show('sending_order');
    const key = `${accountId}:${chatId}`;
    const stored = () =>
      JSON.parse(sessionStorage.getItem('comvorPlacings') || '{}');
    expect(stored()).toHaveProperty(key);
    emitter.emit(CHATWOOT_RESET);
    expect(stored()).toEqual({});
  });

  describe('while the connection is lost', () => {
    const lost = status =>
      status ? failure(status, {}) : new Error('Network Error');

    it.each([
      ['of this person', 'ready_order', undefined],
      ['of a colleague', 'sending_order', undefined],
      ['of this person, 503', 'ready_order', 503],
      ['of a colleague, 403', 'sending_order', 403],
    ])('keeps its warning: %s', async (_, name, status) => {
      if (name === 'ready_order') await place();
      else await show(name);
      await pass(61000);
      comvorSuggestions.read.mockRejectedValue(lost(status));
      await pass(5 * 60000);
      expect(view()).toBe('placing');
      expect(card().text()).toContain(SLOW);
      expect(labels()).toEqual([]);
      reading('none');
      await pass(16000);
      expect(view()).toBe('none');
    });

    it('asks less often, and as before once it is back', async () => {
      await place();
      await pass(10000);
      comvorSuggestions.read.mockRejectedValue(lost());
      await pass(60000);
      let before = reads();
      await pass(60000);
      expect(reads() - before).toBe(4);
      reading('sending_order');
      await pass(16000);
      before = reads();
      await pass(60000);
      expect(reads() - before).toBe(6);
    });

    it.each([false, true])(
      'waits as long as comvor-api asks for, with a new message: %s',
      async isNews => {
        await place();
        await pass(61000);
        comvorSuggestions.read.mockRejectedValue(askToWait(120));
        await pass(2000);
        const before = reads();
        if (isNews) newMessage(chatId);
        await pass(100000);
        expect(reads()).toBe(before);
        expect(card().text()).toContain(SLOW);
        reading('none');
        await pass(21000);
        expect(view()).toBe('none');
        expect(news()).toBe('Sent.');
      }
    );

    it('leaves it to the person when the press itself was lost', async () => {
      comvorSuggestions.press.mockRejectedValueOnce(lost());
      await show('ready_order');
      comvorSuggestions.read.mockRejectedValue(lost());
      await click('Send and place order');
      await click('Try again');
      await pass(10000);
      const before = reads();
      await pass(5 * 60000);
      expect(reads()).toBe(before);
      expect(labels()).toEqual(['Try again']);
    });

    it('is not followed forever', async () => {
      await place();
      comvorSuggestions.read.mockRejectedValue(lost());
      await pass(19 * 60000);
      expect(view()).toBe('placing');
      await pass(90000);
      expect(view()).toBe('failed');
      expect(labels()).toEqual(['Try again']);
    });

    it('says at once when the chat is not there any more', async () => {
      await place();
      comvorSuggestions.read.mockRejectedValue(lost(404));
      await pass(2000);
      expect(view()).toBe('unsure');
    });
  });

  // The computer slept, or the browser held the tab still.
  describe('when nobody could look for a while', () => {
    const UNSURE = "We can't tell if this was sent.";
    const sleepAfter = async (minutes, start, name, edit) => {
      await start();
      await pass(4000);
      reading(name, edit);
      vi.setSystemTime(Date.now() + minutes * 60000);
      await pass(2000);
    };
    const approved = by => {
      const { messages } = store.state.chats[chatId];
      store.commit('chat', {
        id: chatId,
        messages: [
          ...messages,
          {
            ...message(OUTGOING),
            content_attributes: { approved_by_user_id: by },
          },
        ],
      });
    };

    it.each([2, 8.5])('says that it was sent, after %s', async minutes => {
      await sleepAfter(minutes, place, 'none');
      expect(wrapper.text()).not.toContain(UNSURE);
      expect(news()).toBe('Sent.');
    });

    it('says so with its own message in the chat', async () => {
      await place();
      approved(1);
      vi.setSystemTime(Date.now() + 5 * 60000);
      reading('none');
      await pass(2000);
      expect(news()).toBe('Sent.');
    });

    it('cannot tell after more than nine minutes', async () => {
      await sleepAfter(9.5, place, 'none');
      expect(card().text()).toContain(UNSURE);
    });

    // comvor-api names only the last press.
    it('cannot tell when a newer press was refused since', async () => {
      await sleepAfter(3, place, 'notice_price_changed', data => {
        data.notice.suggestion_id = 77;
      });
      expect(wrapper.text()).toContain(UNSURE);
    });

    it('cannot tell when a colleague sent something since', async () => {
      await place();
      approved(2);
      vi.setSystemTime(Date.now() + 3 * 60000);
      reading('none');
      await pass(2000);
      expect(card().text()).toContain(UNSURE);
    });

    it('cannot tell for another Send after 90 seconds', async () => {
      const send = async () => {
        await show('ready_reply');
        reading('sending');
        await click('Send');
      };
      await sleepAfter(2, send, 'none');
      expect(card().text()).toContain(UNSURE);
    });
  });

  describe('in a chat that was left meanwhile', () => {
    // It ends after the given minutes, while another chat is open.
    const leaveUntilItEnds = async (minutes, name, edit, start = place) => {
      await start();
      store.commit('select', otherChatId);
      await pass(minutes * 60000);
      reading(name, edit);
      await pass(30 * 1000);
      store.commit('select', chatId);
      await settled();
      expect(wrapper.text()).not.toContain("We can't tell");
    };

    it.each([3, 9, 19])('says that it was sent, after %s', async minutes => {
      await leaveUntilItEnds(minutes, 'none');
      expect(view()).toBe('none');
      expect(news()).toBe('Sent.');
    });

    it.each([3, 18])('has the card again, after %s', async minutes => {
      await leaveUntilItEnds(minutes, 'ready_order');
      expect(view()).toBe('card');
      expect(labels()).toContain('Send and place order');
    });

    it.each([3, 18])('has what comvor-api says, after %s', async minutes => {
      await leaveUntilItEnds(minutes, 'notice_action_failed', data => {
        data.notice.suggestion_id = 41;
      });
      expect(view()).toBe('notice');
      expect(card().text()).toContain(
        fixture('notice_action_failed').notice.message
      );
    });

    it.each([401, 403, 503])('goes on after a %s', async status => {
      await place();
      store.commit('select', otherChatId);
      await settled();
      comvorSuggestions.read.mockRejectedValue(failure(status, {}));
      await pass(3 * 60000);
      reading('sending_order');
      await pass(10000);
      await leaveUntilItEnds(1, 'none', undefined, () => {});
      expect(news()).toBe('Sent.');
    });

    it('ends when the chat is not there any more', async () => {
      await place();
      store.commit('select', otherChatId);
      await settled();
      comvorSuggestions.read.mockRejectedValue(failure(404, {}));
      await pass(4000);
      const before = reads();
      // Longer than the pause of a chat that is not there.
      await pass(6 * 60000);
      expect(reads()).toBe(before);
    });
  });

  it('works when the storage is full', async () => {
    await show('ready_order');
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('QuotaExceededError');
    });
    reading('sending_order');
    await click('Send and place order');
    await pass(61000);
    expect(card().text()).toContain(SLOW);
  });
});

describe('bold text', () => {
  const PART = '[data-testid="suggestion-text"]';
  const showText = (text, name = 'ready_reply', change = () => {}) =>
    show(name, data => {
      const { suggestion } = data;
      suggestion.text = text;
      suggestion.customer_gets.find(part => part.type === 'text').text = text;
      change(suggestion);
    });
  const bold = () => wrapper.findAll(`${PART} strong`).map(item => item.text());

  it('is bold, without the signs', async () => {
    await showText('Your order:\n**Swaddle** × 1, __MVR 155__');
    expect(bold()).toEqual(['Swaddle', 'MVR 155']);
    expect(wrapper.find(PART).element.textContent).toBe(
      'Your order:\nSwaddle × 1, MVR 155'
    );
  });

  it('lets nothing else through: it stays text', async () => {
    const text =
      '<b>a</b> <img src=x onerror=alert(1)> [link](http://a.test) # b *c* `d`';
    await showText(`${text} **<i>e</i>**`);
    expect(wrapper.find(PART).element.textContent).toBe(`${text} <i>e</i>`);
    expect(wrapper.findAll(`${PART} :is(b, i, a, em, code, h1, img)`)).toEqual(
      []
    );
    expect(bold()).toEqual(['<i>e</i>']);
  });

  it('is typed with its signs in Edit', async () => {
    await showText('We have **two** left.');
    await click('Edit');
    expect(input().element.value).toBe('We have **two** left.');
  });

  it('is bold in the words below a photo too', async () => {
    await show('ready_reply_with_photo_and_buttons', data => {
      const photo = data.suggestion.customer_gets.find(
        part => part.type === 'photo'
      );
      photo.caption = 'This is the **blue** one.';
    });
    expect(card().text()).toContain('This is the blue one.');
    expect(card().find('strong').text()).toBe('blue');
  });

  it('goes together with a piece that comes with the press', async () => {
    await show('ready_order', data => {
      const text = 'Your order **(order number)** is placed.';
      data.suggestion.customer_gets.find(part => part.type === 'text').text =
        text;
    });
    const number = wrapper.find(`${PART} strong`);
    expect(number.text()).toBe('(order number)');
    expect(number.classes()).toContain('bg-n-slate-4');
  });
});
