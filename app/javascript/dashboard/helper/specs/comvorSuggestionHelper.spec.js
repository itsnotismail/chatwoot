import { readFileSync, readdirSync } from 'fs';
import MessageFormatter from 'shared/helpers/MessageFormatter';
import {
  changesToSend,
  formatMinor,
  hasSomethingToSend,
  isCorrected,
  isEditChanged,
  isTextIn,
  joinTextParts,
  noticeLook,
  openEdit,
  readCard,
  splitBold,
  splitTokens,
} from '../comvorSuggestionHelper';

const FOLDER = 'spec/fixtures/comvor_suggestions';
const fixture = name => JSON.parse(readFileSync(`${FOLDER}/${name}.json`));
const names = readdirSync(FOLDER)
  .filter(name => name.endsWith('.json'))
  .map(name => name.replace('.json', ''));

const change = (name, edit) => {
  const data = fixture(name);
  edit(data);
  return data;
};

describe('readCard', () => {
  it.each(names.filter(name => !/^(unknown|send_202|reason)/.test(name)))(
    'knows everything in %s',
    name => {
      const data = fixture(name);
      const card = readCard(data);

      expect(card.isUnknown).toBeUndefined();
      expect(card.state).toBe(data.state);
      expect(card.suggestion).toEqual(data.suggestion);
      expect(card.notice).toEqual(data.notice);
      expect(card.pollAfterMs).toBe(data.poll_after_ms);
    }
  );

  it.each(names.filter(name => name.startsWith('unknown')))(
    'turns %s into the update notice, without the suggestion',
    name => {
      const card = readCard(fixture(name));

      expect(card.isUnknown).toBe(true);
      expect(card.state).toBe('notice');
      expect(card.notice.code).toBe('update_app');
      expect(card.suggestion).toBeNull();
    }
  );

  it.each([
    ['nothing', () => undefined],
    ['a string', () => '<html></html>'],
    ['no suggestion', () => change('ready_reply', d => delete d.suggestion)],
    [
      'no parts',
      () => change('ready_reply', d => delete d.suggestion.customer_gets),
    ],
    [
      'a text that is not text',
      () =>
        change('ready_reply', d => {
          d.suggestion.customer_gets[0].text = { a: 1 };
        }),
    ],
    [
      'no button label',
      () =>
        change('ready_reply', d => {
          d.suggestion.main_button = '';
        }),
    ],
    [
      'a blank button label',
      () =>
        change('ready_reply', d => {
          d.suggestion.main_button = ' ';
        }),
    ],
    [
      'an order whose button does not say so',
      () =>
        change('ready_order', d => {
          d.suggestion.main_button = 'Send';
        }),
    ],
    [
      'a picked action without a line',
      () =>
        change('ready_reply_close', d => {
          d.suggestion.actions[0].line = ' ';
        }),
    ],
    [
      'an action without a label',
      () =>
        change('ready_reply_close', d => {
          d.suggestion.actions[0].edit_label = '';
        }),
    ],
    [
      'an order without its order',
      () =>
        change('ready_order', d => {
          d.suggestion.order = null;
        }),
    ],
    [
      'a reply with an order',
      () =>
        change('ready_reply', d => {
          d.suggestion.order = fixture('ready_order').suggestion.order;
        }),
    ],
    [
      'an order without a total',
      () => change('ready_order', d => delete d.suggestion.order.total_minor),
    ],
    [
      'an order box that is not the only one',
      () =>
        change('ready_order_summary', d => {
          d.suggestion.customer_gets[0].order_box = true;
        }),
    ],
    [
      'an order box in a reply',
      () =>
        change('ready_reply', d => {
          d.suggestion.customer_gets[0].order_box = true;
        }),
    ],
    [
      'two editable texts',
      () =>
        change('ready_reply', d =>
          d.suggestion.customer_gets.push(d.suggestion.customer_gets[0])
        ),
    ],
    [
      'a notice state without a notice',
      () =>
        change('notice_no_answer', d => {
          d.notice = null;
        }),
    ],
    [
      'a code every object has',
      () =>
        change('notice_no_answer', d => {
          d.notice.code = 'toString';
        }),
    ],
    [
      'an unknown notice beside a card',
      () =>
        change('ready_reply', d => {
          d.notice = { code: 'new', title: '', message: 'x', suggestion_id: 1 };
        }),
    ],
  ])('turns an answer with %s into the update notice', (_, make) => {
    expect(readCard(make()).isUnknown).toBe(true);
  });

  it('needs no line for an action that is not picked', () => {
    const card = readCard(
      change('ready_reply_close', d => {
        Object.assign(d.suggestion.actions[0], { picked: false, line: '' });
      })
    );
    expect(card.isUnknown).toBeUndefined();
  });

  it('tells which press was refused, also in an answer it does not know', () => {
    const refused = d => {
      d.notice.suggestion_id = 41;
    };
    expect(readCard(change('notice_no_answer', refused)).refusedId).toBe(41);
    expect(readCard(change('unknown_notice_code', refused)).refusedId).toBe(41);
    expect(readCard(fixture('unknown_kind')).refusedId).toBeNull();
    expect(readCard(fixture('ready_reply')).refusedId).toBeNull();
  });

  it('ignores fields it does not know, and keeps polling an unknown answer', () => {
    const more = change('ready_reply', d => {
      d.new_field = 1;
      d.suggestion.new_field = { a: 1 };
      d.suggestion.customer_gets[0].new_field = 'x';
    });
    expect(readCard(more).isUnknown).toBeUndefined();

    expect(readCard({ state: 'new', poll_after_ms: 2000 }).pollAfterMs).toBe(
      2000
    );
  });

  it('never polls faster than once a second', () => {
    expect(readCard({ state: 'writing', poll_after_ms: 1 }).pollAfterMs).toBe(
      1000
    );
  });
});

describe('noticeLook', () => {
  it.each([
    ['customer_wrote_again', false, false],
    ['already_answered', false, false],
    ['limit_reached', false, false],
    ['window_closed', false, false],
    ['no_answer', false, true],
    ['mode_changed', false, true],
    ['action_failed', false, true],
    ['update_app', false, true],
    ['price_changed', true, true],
    ['out_of_stock', true, true],
    ['confirm_again', true, true],
    ['ewity_refused', true, true],
    ['ewity_unknown', true, true],
    ['fee_quote_needed', true, true],
  ])('%s: box %s, dismiss %s', (code, box, dismiss) => {
    expect(noticeLook(code)).toEqual({ box, dismiss });
  });
});

describe('what the customer gets', () => {
  it('joins locked texts that follow each other with a blank line', () => {
    const text = (value, extra) => ({
      type: 'text',
      text: value,
      locked: true,
      ...extra,
    });
    const joined = joinTextParts([
      text('a'),
      text('b'),
      text('box', { order_box: true }),
      text('c'),
      { type: 'buttons', options: ['Yes'] },
      text('d'),
    ]);

    expect(joined.map(part => part.text || part.type)).toEqual([
      'a\n\nb',
      'box',
      'c',
      'buttons',
      'd',
    ]);
  });

  it('marks only the pieces an order fills in later', () => {
    const text = 'Order (order number) is placed. Pay: (payment link)';

    expect(
      splitTokens(text, { payment_link: true })
        .filter(piece => piece.isToken)
        .map(piece => piece.text)
    ).toEqual(['(order number)', '(payment link)']);
    expect(
      splitTokens(text, { payment_link: false })
        .filter(piece => piece.isToken)
        .map(piece => piece.text)
    ).toEqual(['(order number)']);
    expect(splitTokens(text, null)).toEqual([{ text, isToken: false }]);
    expect(
      splitTokens(text, { payment_link: true })
        .map(piece => piece.text)
        .join('')
    ).toBe(text);
  });

  it.each([
    [35000, 'MVR', 'MVR 350'],
    [35050, 'MVR', 'MVR 350.50'],
    [35005, 'MVR', 'MVR 350.05'],
    [0, 'MVR', 'MVR 0'],
    [123456700, 'MVR', 'MVR 1234567'],
    [35000, '', '350'],
  ])('writes %s %s as %s', (minor, currency, text) => {
    expect(formatMinor(minor, currency)).toBe(text);
  });
});

describe('an edit', () => {
  const edit = (name, changes = {}) => ({
    ...openEdit(fixture(name).suggestion),
    ...changes,
  });

  it('sends nothing when nothing changed', () => {
    expect(changesToSend(null)).toEqual({});
    expect(changesToSend(edit('ready_reply_handover'))).toEqual({});
    expect(isCorrected(null)).toBe(false);
    expect(isCorrected(edit('ready_reply_handover'))).toBe(false);
  });

  it('sends only what changed', () => {
    const changed = edit('ready_reply_with_actions', { text: ' New text ' });
    expect(changesToSend(changed)).toEqual({ text: 'New text' });
    expect(isCorrected(changed)).toBe(true);

    const unticked = edit('ready_reply_with_actions');
    unticked.actions[1].picked = false;
    expect(changesToSend(unticked)).toEqual({
      actions: [{ kind: 'close', picked: false }],
    });
    expect(isCorrected(unticked)).toBe(true);
  });

  it('may be empty only with a sentence of a picked action', () => {
    const empty = edit('ready_reply_handover', { text: '  ' });
    expect(hasSomethingToSend(empty)).toBe(true);
    empty.actions[0].picked = false;
    expect(hasSomethingToSend(empty)).toBe(false);
    expect(hasSomethingToSend(edit('ready_reply_close', { text: '' }))).toBe(
      false
    );
  });

  it('is changed by a new text and by any tick', () => {
    expect(isEditChanged(null)).toBe(false);
    expect(isEditChanged(edit('ready_reply_close'))).toBe(false);
    expect(isEditChanged(edit('ready_reply_close', { text: 'New' }))).toBe(
      true
    );
    [true, false].forEach(picked => {
      const ticked = openEdit(
        change('ready_reply_close', d => {
          d.suggestion.actions[0].picked = picked;
        }).suggestion
      );
      ticked.actions[0].picked = !picked;
      expect(isEditChanged(ticked)).toBe(true);
    });
  });
});

describe('isTextIn', () => {
  it.each([
    ['Hi!\n\n1 \\* 2 is\nfine.', 'Hi!\n1 * 2 is fine.', true],
    ['Before. ޢައްދު ކިހިނެއް؟ After', 'ޢައްދު ކިހިނެއް؟', true],
    ['', 'Hi', false],
    ['Hi', 'Hi there', false],
    ['Hello', '👍', false],
    ['Hello 👍\n\n🙏', '👍\n🙏', true],
    ['\\*\\*\\*', '***', true],
    ['?', '!', false],
    ['ޢއދ', 'ޢައްދު', false],
  ])('%j holds %j: %s', (draft, text, isIn) => {
    expect(isTextIn(draft, text)).toBe(isIn);
  });
});

describe('the words beside an order, in the answer', () => {
  const ORDERS = ['ready_order_with_words', 'ready_order_summary'];
  const changed = (name, edit) =>
    readCard(change(name, ({ suggestion }) => edit(suggestion))).isUnknown;

  it.each(['ready_reply', ...ORDERS])(
    'are exactly one part of %s when it is editable',
    name => {
      expect(
        changed(name, suggestion => {
          suggestion.customer_gets[0].locked = true;
        })
      ).toBe(true);
      expect(
        changed(name, suggestion =>
          suggestion.customer_gets.push({
            type: 'text',
            text: 'More',
            locked: false,
          })
        )
      ).toBe(true);
    }
  );

  it.each([...ORDERS, 'ready_reply'])(
    'are no part of %s when it is not editable',
    name => {
      const lock = suggestion => {
        suggestion.editable = false;
        suggestion.text = '';
        suggestion.customer_gets[0].locked = true;
      };
      expect(changed(name, lock)).toBeUndefined();
      expect(
        changed(name, suggestion => {
          lock(suggestion);
          suggestion.customer_gets[0].locked = false;
        })
      ).toBe(true);
      expect(
        changed(name, suggestion => {
          lock(suggestion);
          suggestion.text = 'Words';
        })
      ).toBe(true);
    }
  );

  it('may miss what the customer wrote after the yes, but it is text', () => {
    const say = value =>
      changed('ready_order', suggestion => {
        suggestion.said_yes = value;
      });
    expect(say(undefined)).toBeUndefined();
    expect(say({ a: 1 })).toBe(true);
  });

  it.each(ORDERS)('may be deleted from %s, and only the text goes', name => {
    const edit = { ...openEdit(fixture(name).suggestion), text: ' ' };
    expect(hasSomethingToSend(edit)).toBe(true);
    expect(changesToSend(edit)).toEqual({ text: '' });
    expect(isCorrected(edit)).toBe(true);
  });
});

describe('splitBold', () => {
  const TEXTS = [
    'No signs at all.',
    '**All of it**',
    'Swaddle **MVR 155** and __two__ more',
    '**one\ntwo**',
    '**not\n\nover paragraphs**',
    'Not ** closed, and 2 ** 3 ** 4',
    'snake__case__name and a**b**c',
    '**ބޮނޑި** އެނދު: **350**',
    '**a **b** c**',
    '****',
    '',
  ];
  const boldOf = text =>
    splitBold(text)
      .filter(piece => piece.isBold)
      .map(piece => piece.text);

  // The chat is the measure: the same words are bold there after the press.
  it.each(TEXTS)('has the same words bold as the chat: %j', text => {
    const html = new DOMParser().parseFromString(
      new MessageFormatter(text).formattedMessage,
      'text/html'
    );
    const inChat = [...html.querySelectorAll('strong')]
      .filter(item => !item.parentElement.closest('strong'))
      .map(item => item.textContent);
    expect(boldOf(text)).toEqual(inChat);
  });

  it.each(TEXTS)('loses only the signs: %j', text => {
    const without = signs => signs.replace(/[*_]/g, '');
    const shown = splitBold(text)
      .map(piece => piece.text)
      .join('');
    expect(without(shown)).toBe(without(text));
  });

  it('leaves every other sign alone', () => {
    const text =
      '# a\n- b\n> c\n1. d *e* _f_ ~~g~~ `h` [i](j) ![k](l) <b>m</b> &amp; \\*n\\* https://o.test\n---\n    p';
    expect(splitBold(text)).toEqual([{ text, isBold: false }]);
  });
});
