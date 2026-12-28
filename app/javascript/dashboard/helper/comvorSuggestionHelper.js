import MarkdownIt from 'markdown-it';

// Reads what comvor-api says about a suggestion. Contract:
// docs/contracts/reply-suggestions.md in comvor-api.
//
// A person approves what the card shows, so a card never shows part of an
// answer: anything here that this version does not know makes the whole answer
// the "update" notice, which has no Send.

const STATES = ['none', 'writing', 'ready', 'sending', 'notice'];
// The AI's own words stand beside the order here: a person may change or delete
// them, never the order.
const ORDER_KINDS = ['order_summary', 'order'];
const KINDS = ['reply', ...ORDER_KINDS, 'new_total'];
const ACTION_KINDS = ['handover', 'close'];
// The one label that says that the press places an order.
const PLACE_ORDER = 'Send and place order';

const LINE = { box: false, dismiss: false };
const LINE_WITH_DISMISS = { box: false, dismiss: true };
const BOX = { box: true, dismiss: true };

export const UPDATE_APP = 'update_app';

const NOTICES = {
  customer_wrote_again: LINE,
  already_answered: LINE,
  limit_reached: LINE,
  window_closed: LINE,
  no_answer: LINE_WITH_DISMISS,
  mode_changed: LINE_WITH_DISMISS,
  action_failed: LINE_WITH_DISMISS,
  [UPDATE_APP]: LINE_WITH_DISMISS,
  price_changed: BOX,
  out_of_stock: BOX,
  confirm_again: BOX,
  ewity_refused: BOX,
  ewity_unknown: BOX,
  fee_quote_needed: BOX,
};

export const noticeLook = code => NOTICES[code];

// An order may have been placed without the customer being told. The person who
// pressed learns that in every state, not only in "notice".
export const isAlwaysTold = notice => notice?.code === 'action_failed';

const isText = value => typeof value === 'string';
const isOptionalText = value => value === undefined || isText(value);
const hasWords = value => isText(value) && !!value.trim();
const isObject = value =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const isListOf = (value, isKnown) =>
  Array.isArray(value) && value.every(isKnown);

const isKnownPart = part => {
  if (!isObject(part)) return false;
  if (part.type === 'text') return isText(part.text);
  if (part.type === 'photo') {
    return (
      isText(part.url) &&
      isOptionalText(part.caption) &&
      isOptionalText(part.label)
    );
  }
  return part.type === 'buttons' && isListOf(part.options, isText);
};

// What a press also does is always written out: on the card when it is picked,
// and beside its box in Edit.
const isKnownAction = action =>
  isObject(action) &&
  ACTION_KINDS.includes(action.kind) &&
  typeof action.picked === 'boolean' &&
  [action.line, action.edit_label, action.sentence].every(isText) &&
  hasWords(action.edit_label) &&
  (!action.picked || hasWords(action.line));

const isKnownOrder = order =>
  isObject(order) &&
  isListOf(
    order.lines,
    line =>
      isObject(line) &&
      isText(line.name) &&
      Number.isFinite(line.quantity) &&
      Number.isFinite(line.line_minor)
  ) &&
  Number.isFinite(order.fee_minor) &&
  Number.isFinite(order.total_minor);

const isKnownSuggestion = suggestion => {
  if (!isObject(suggestion)) return false;

  const { kind, customer_gets: parts, order } = suggestion;
  const isEditable = suggestion.editable === true;
  if (!isListOf(parts, isKnownPart)) return false;
  const boxes = parts.filter(part => part.order_box).length;
  // The one text a person can edit.
  const inputs = parts.filter(
    part => part.type === 'text' && part.locked === false
  ).length;

  return (
    !!suggestion.id &&
    KINDS.includes(kind) &&
    boxes === (kind === 'order_summary' ? 1 : 0) &&
    inputs === (isEditable ? 1 : 0) &&
    isListOf(suggestion.actions, isKnownAction) &&
    (ORDER_KINDS.includes(kind) ? isKnownOrder(order) : !order) &&
    isText(suggestion.text) &&
    (isEditable || !suggestion.text) &&
    isOptionalText(suggestion.said_yes) &&
    (kind === 'order'
      ? suggestion.main_button === PLACE_ORDER
      : hasWords(suggestion.main_button))
  );
};

const isKnownNotice = notice =>
  isObject(notice) &&
  Object.keys(NOTICES).includes(notice.code) &&
  isText(notice.message) &&
  isOptionalText(notice.title);

const hasSuggestion = state => state === 'ready' || state === 'sending';

const isKnownAnswer = ({ state, suggestion, notice }) => {
  if (!STATES.includes(state)) return false;
  if (notice ? !isKnownNotice(notice) : state === 'notice') return false;

  return !hasSuggestion(state) || isKnownSuggestion(suggestion);
};

export const EMPTY_CARD = {
  state: 'none',
  suggestion: null,
  notice: null,
  refusedId: null, // the suggestion whose press sent nothing
  canSaveNote: false,
  pollAfterMs: 0,
};

export const readCard = data => {
  const answer = isObject(data) ? data : {};
  const pollAfterMs =
    answer.poll_after_ms > 0 ? Math.max(answer.poll_after_ms, 1000) : 0;

  const refusedId = answer.notice?.suggestion_id || null;

  if (!isKnownAnswer(answer)) {
    return {
      ...EMPTY_CARD,
      state: 'notice',
      isUnknown: true,
      notice: {
        code: UPDATE_APP,
        suggestion_id: answer.suggestion?.id || refusedId,
      },
      refusedId,
      pollAfterMs,
    };
  }

  return {
    state: answer.state,
    suggestion: hasSuggestion(answer.state) ? answer.suggestion : null,
    notice: answer.notice || null,
    refusedId,
    canSaveNote: answer.can_save_note === true,
    pollAfterMs,
  };
};

// Text parts that follow each other reach the customer as one message, with a
// blank line between them.
export const joinTextParts = parts =>
  parts.reduce((joined, part) => {
    const last = joined[joined.length - 1];
    const isPlain = item =>
      item?.type === 'text' && !item.order_box && item.locked !== false;
    if (isPlain(part) && isPlain(last)) {
      joined[joined.length - 1] = {
        ...last,
        text: `${last.text}\n\n${part.text}`,
      };
      return joined;
    }
    return [...joined, part];
  }, []);

// Only the rule for bold and italics, the same as in the chat. It gives tokens
// here, never HTML.
const markdown = new MarkdownIt('zero').enable('emphasis');

// Splits a text at what the chat draws bold. All other signs stay as they are.
export const splitBold = text => {
  const pieces = [];
  const add = (piece, isBold) => {
    const last = pieces.at(-1);
    if (last?.isBold === isBold) last.text += piece;
    else if (piece) pieces.push({ text: piece, isBold });
  };
  // Bold ends with its paragraph.
  text.split(/(\n\s*\n)/).forEach(paragraph => {
    let depth = 0;
    markdown.parseInline(paragraph, {})[0].children.forEach(token => {
      if (token.type === 'strong_open') depth += 1;
      else if (token.type === 'strong_close') depth -= 1;
      else add(token.content || token.markup, depth > 0);
    });
  });
  return pieces;
};

// Splits the text of an order at the pieces that do not exist before the
// press, so that the card can mark them.
export const splitTokens = (text, order) => {
  if (!order) return [{ text, isToken: false }];

  const tokens = order.payment_link
    ? /(\(order number\)|\(payment link\))/
    : /(\(order number\))/;
  return text
    .split(tokens)
    .map((piece, index) => ({ text: piece, isToken: index % 2 === 1 }))
    .filter(piece => piece.text);
};

// "MVR 350", "MVR 350.50": no thousands separator, decimals only when needed.
export const formatMinor = (minor, currency) => {
  const amount = minor % 100 ? (minor / 100).toFixed(2) : String(minor / 100);
  return currency ? `${currency} ${amount}` : amount;
};

export const openEdit = suggestion => ({
  id: suggestion.id,
  kind: suggestion.kind,
  text: suggestion.text,
  originalText: suggestion.text,
  parts: suggestion.customer_gets,
  actions: suggestion.actions.map(action => ({
    ...action,
    originallyPicked: action.picked,
  })),
});

export const isTextChanged = edit =>
  !!edit && edit.text.trim() !== edit.originalText.trim();

// Changed words that are worth keeping when they cannot be sent.
export const hasTypedText = edit => isTextChanged(edit) && !!edit.text.trim();

// "What was wrong?" is asked after a change of the text or an unticked action.
export const isCorrected = edit =>
  isTextChanged(edit) ||
  !!edit?.actions.some(action => action.originallyPicked && !action.picked);

// An empty text may go beside an order, or when a picked action has a sentence
// of its own.
export const hasSomethingToSend = edit =>
  ORDER_KINDS.includes(edit.kind) ||
  !!edit.text.trim() ||
  edit.actions.some(action => action.picked && action.sentence);

// Only what the person changed is sent; what is left out stays as it was.
export const changesToSend = edit => {
  const changes = {};
  if (isTextChanged(edit)) changes.text = edit.text.trim();

  const actions = (edit?.actions || [])
    .filter(action => action.picked !== action.originallyPicked)
    .map(({ kind, picked }) => ({ kind, picked }));
  if (actions.length) changes.actions = actions;

  return changes;
};

export const isEditChanged = edit =>
  Object.keys(changesToSend(edit)).length > 0;

// The reply box writes line breaks and signs in its own way, so only letters
// and digits tell whether it took a text. One without any, such as a thumbs up,
// is compared as it is, except for spaces and escaping.
export const isTextIn = (draft, text) => {
  const isIn = noise =>
    draft.replace(noise, '').includes(text.replace(noise, ''));
  return isIn(
    /[\p{L}\p{N}]/u.test(text) ? /[^\p{L}\p{M}\p{N}]+/gu : /[\s\\]+/g
  );
};
