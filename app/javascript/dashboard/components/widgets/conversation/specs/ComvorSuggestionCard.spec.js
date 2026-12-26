import { readFileSync } from 'fs';
import { flushPromises, mount } from '@vue/test-utils';
import { createStore } from 'vuex';
import comvorSuggestions from 'dashboard/api/comvorSuggestions';
import draftMessages from 'dashboard/store/modules/draftMessages';
import { BUS_EVENTS } from 'shared/constants/busEvents';
import { emitter } from 'shared/helpers/mitt';
import ComvorSuggestionCard from '../ComvorSuggestionCard.vue';

vi.mock('dashboard/api/comvorSuggestions', () => ({
  default: { read: vi.fn(), press: vi.fn() },
}));

const fixture = name =>
  JSON.parse(readFileSync(`spec/fixtures/comvor_suggestions/${name}.json`));

const failure = (status, data) =>
  Object.assign(new Error('failed'), { response: { status, data } });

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
    state: { accountId, selectedId: chatId, chats: {}, signature: '' },
    getters: {
      getSelectedChat: state => state.chats[state.selectedId] || {},
      getCurrentAccountId: state => state.accountId,
      getMessageSignature: state => state.signature,
      'inboxes/getInbox': () => () => ({ channel_type: 'Channel::Whatsapp' }),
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

beforeEach(() => {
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
    ['ready_order_summary', ['Dismiss', 'Send']],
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
    expect(card().text()).toContain('The customer said yes.');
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
    expect(labels()).toEqual(['Try again']);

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
    await pass(5000);
    expect(input().element.value).toBe('My own words');
    expect(labels()).toEqual(['Try again']);
  });
});

describe('polling', () => {
  it('does not hold the button again for an answer that changed nothing', async () => {
    await show('ready_reply');
    store.commit('chat', { id: chatId, updated_at: 3 });
    await flushPromises();
    expect(reads()).toBe(2);
    await click('Send');
    expect(presses('send')).toHaveLength(1);
  });

  it('asks every two seconds, and stops after 90', async () => {
    reading('writing');
    await mountCard();
    await pass(10000);
    expect(reads()).toBe(6);
    await pass(90000);
    const total = reads();
    expect(total).toBeLessThanOrEqual(46);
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
    const total = reads();
    await pass(600000);
    expect(reads()).toBe(total);

    reading('none');
    await click('Try again');
    expect(news()).toBe('Sent.');
  });

  it('starts again with a new message', async () => {
    reading('writing');
    await mountCard();
    await pass(100000);
    const total = reads();
    newMessage(chatId);
    await pass(10000);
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
    const total = reads();
    await pass(10000);
    expect(reads()).toBe(total + 5);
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
    await flushPromises();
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

describe('when comvor-api does not answer', () => {
  it.each([401, 404, 429, 500, 503])(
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

  it('tries once more by itself, then offers Try again', async () => {
    await show('ready_reply');
    comvorSuggestions.read.mockRejectedValue(failure(503));
    newMessage(chatId);
    await flushPromises();
    expect(view()).toBe('card');
    await pass(2000);
    expect(labels()).toEqual(['Try again']);
    const total = reads();
    await pass(60000);
    expect(reads()).toBe(total);

    reading('ready_reply');
    await click('Try again');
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
