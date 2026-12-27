import {
  computed,
  onBeforeUnmount,
  onMounted,
  reactive,
  ref,
  unref,
  watch,
} from 'vue';
import comvorSuggestions from 'dashboard/api/comvorSuggestions';
import { CHATWOOT_RESET } from 'dashboard/constants/appEvents';
import { LocalStorage } from 'shared/helpers/localStorage';
import { emitter } from 'shared/helpers/mitt';
import SessionStorage from 'shared/helpers/sessionStorage';
import {
  EMPTY_CARD,
  changesToSend,
  hasSomethingToSend,
  hasTypedText,
  isAlwaysTold,
  isCorrected,
  isEditChanged,
  openEdit,
  readCard,
} from 'dashboard/helper/comvorSuggestionHelper';

const SECOND = 1000;
// How long a press is followed. After a longer gap its outcome is not known:
// a refusal is only reported for a while.
const PRESS_FOR = 90 * SECOND;
// An order is placed in that time, or comvor-api ends its card and says what it
// knows: mostly after seven to ten minutes, at the latest after about eighteen.
const ORDER_FOR = 20 * 60 * SECOND;
// How old the last look at a press may be to say that it was sent. comvor-api
// names a refusal for ten minutes. A reply is not worth the risk: it stands in
// the chat, or a person writes it again.
const ORDER_SEEN_FOR = 9 * 60 * SECOND;
const WRITING_FOR = 150 * SECOND;
// comvor-api says itself when to stop asking for a suggestion that is late. This
// is for when it does not answer.
const LATE_FOR = 10 * 60 * SECOND;
const PRESS_POLL = 2 * SECOND;
// An order that was not placed after PRESS_FOR takes minutes. comvor-api limits
// how often one person may ask, in all chats together.
const LONG_ORDER_POLL = 10 * SECOND;
// An order can take minutes. This much later a second line says so.
const SLOW_AFTER = 60 * SECOND;
// Chatwoot tells the browser about a tap on a button before it tells
// comvor-api, which cannot say that one is missing. So it is asked a few times.
const TAP_TAKES = 15 * SECOND;
const RETRY_AFTER = 3 * SECOND;
// An order is asked about until it ends, each time after a longer wait.
const RETRY_AT_MOST = 15 * SECOND;
// When the first read of an opened chat fails: about 3 and 10 seconds later.
const OPENING_RETRIES = [3 * SECOND, 7 * SECOND];
// A changed chat is read this much later. One message of a customer changes the
// chat several times, and this makes one read of all of them.
const CHANGES_TAKE = 1 * SECOND;
const ASK_FOR = 30 * SECOND;
// How long an account or a chat is left alone after a 401, 403 or 404, and an
// account after a 429 that does not say it. A 429 can ask for ten minutes at most.
const TURNED_AWAY_FOR = 5 * 60 * SECOND;
const TOO_MANY_FOR = 60 * SECOND;
const TOO_MANY_AT_MOST = 10 * 60 * SECOND;
// A press meant for what was here a moment ago must not land on what is here
// now: a double click on Edit would otherwise press the Send that replaces it.
const SETTLE_NEW_CARD = 900;
const SETTLE = 500;
const HIDDEN_NOTICES = 'comvorHiddenNotices';
// What this person pressed Send for, the last ones. In the tab, because a chat is
// forgotten when it is left, and a phone loads the page again.
const PRESSES = 'comvorPresses';
const PRESSES_KEPT = 50;
// The order that is on its way in each chat, and when this device first saw
// that. In the tab, for a page that is loaded again meanwhile.
const PLACINGS = 'comvorPlacings';
// How long the line about a lost message is kept when nobody dismisses it.
const LINE_FOR = 24 * 60 * 60 * SECOND;

// What is going on in each chat. It outlives the component, so that a press
// that is still on its way, and text a person typed, are there again after
// they looked at another chat. Every answer goes to the chat that asked.
const sessions = new Map();

const followFor = ({ kind } = {}) => (kind === 'order' ? ORDER_FOR : PRESS_FOR);
const seenFor = ({ kind }) => (kind === 'order' ? ORDER_SEEN_FOR : PRESS_FOR);
// comvor-api has an order and did not say yet what it came to: of this person,
// or of a colleague. Until then nobody should place it by hand.
const isOrdering = ({ press, card }) =>
  press
    ? press.isAccepted && press.kind === 'order'
    : card?.state === 'sending' && card.suggestion.kind === 'order';

// Which accounts had an answer since the page was loaded.
const answeredAccounts = new Set();
// The accounts and the chats that are left alone: until when, and what to say
// about it.
const pauses = new Map();

const questionTimers = new WeakMap();
const followTimers = new WeakMap();
// What goes on with a chat after a press, in the card that shows it now. A press
// can end after its own card is gone.
const openIn = new WeakMap();

// At log-out. Nobody is told any more what a press came to.
emitter.on(CHATWOOT_RESET, () => {
  sessions.forEach(theirs => {
    clearTimeout(questionTimers.get(theirs));
    clearTimeout(followTimers.get(theirs));
    theirs.reading = null;
  });
  sessions.clear();
  answeredAccounts.clear();
  pauses.clear();
  SessionStorage.remove(PRESSES);
  SessionStorage.remove(PLACINGS);
});

const newSession = (accountId, conversationId) =>
  reactive({
    accountId,
    conversationId,
    card: null,
    isLoaded: false, // the card was read since this chat was opened
    // When the last answered read began: the customer's newest message, the
    // newest one of anybody, and how many own replies were counted.
    readUpTo: null,
    readUpToAny: null,
    readUpToReplies: 0,
    // Own replies that were accepted from this browser, or that arrived late.
    replies: 0,
    readAt: 0, // when it began
    tappedAt: 0, // when the customer last answered with a button
    failure: '', // UNREACHABLE, TOO_MANY, BROKEN
    isExpired: false, // asked for as long as it makes sense
    misses: 0,
    openingRetries: 0,
    reading: null,
    readAgain: false,
    isOverdue: false, // to be read when the pause of the account ends
    busy: '', // the press whose answer is not back yet: send, dismiss
    press: null, // a Send whose outcome is not known yet
    sent: null, // a Send that went out, until the person was told
    unsure: null, // a Send whose outcome cannot be known any more
    edit: null,
    moving: null, // an edit whose text is on its way to the reply box
    question: null, // after a press: what was wrong, and the note
    hiddenNotices: [],
    // What comvor-api says about a failed press of this person, the newest last.
    // It names only the last press. When an order was placed and the customer was
    // not told, the line is kept until it is dismissed.
    lines: [],
  });

const keyOf = theirs => `${theirs.accountId}:${theirs.conversationId}`;

const failureOf = status =>
  ({ 429: 'TOO_MANY', 400: 'BROKEN' })[status] || 'UNREACHABLE';

// With these a press was turned away before anything was done.
const TURNED_AWAY = [400, 401, 403, 404, 429];
// With these, asking again changes nothing.
const NOT_FOR_US = [401, 403, 404];

const pauseOf = theirs =>
  [theirs.accountId, keyOf(theirs)]
    .map(key => pauses.get(key))
    .find(pause => pause?.until > Date.now());
const pauseFor = (key, status, delay) =>
  pauses.set(key, {
    until: Date.now() + delay,
    failure: failureOf(status),
  });
// For every call: a 429 says how long to wait.
const noteTooMany = (theirs, { response } = {}) => {
  if (response?.status !== 429) return;
  const asked = Number(response.headers?.['retry-after']) * SECOND;
  pauseFor(
    theirs.accountId,
    429,
    Math.min(asked >= SECOND ? asked : TOO_MANY_FOR, TOO_MANY_AT_MOST)
  );
};

// For every read. An account without suggestions makes no stream of failing
// calls. Once it had an answer, one chat that this person may not see does not
// hide the card in the others.
const noteTurnedAway = (theirs, status) => {
  const { accountId } = theirs;
  if (!NOT_FOR_US.includes(status)) return;
  if (!answeredAccounts.has(accountId)) {
    pauseFor(accountId, status, TURNED_AWAY_FOR);
  } else if (status === 404) {
    pauseFor(keyOf(theirs), status, TURNED_AWAY_FOR);
  }
};

// A full storage must not stop a Send or a Dismiss.
const tryTo = store => {
  try {
    store();
  } catch {
    // It is not remembered then.
  }
};
const pressed = () => SessionStorage.get(PRESSES) || [];
const notePress = key => {
  if (pressed().includes(key)) return;
  tryTo(() =>
    SessionStorage.set(PRESSES, [...pressed(), key].slice(-PRESSES_KEPT))
  );
};

const storedPlacings = () => SessionStorage.get(PLACINGS) || {};
const placingSince = (theirs, id) => {
  const key = keyOf(theirs);
  const known = storedPlacings()[key];
  if (known?.id === id) return known.at;
  const placing = { id, at: Date.now() };
  tryTo(() =>
    SessionStorage.set(PLACINGS, { ...storedPlacings(), [key]: placing })
  );
  return placing.at;
};
const endPlacing = theirs => {
  const key = keyOf(theirs);
  const { [key]: ended, ...others } = storedPlacings();
  if (ended) tryTo(() => SessionStorage.set(PLACINGS, others));
};

// Of this person, or of a colleague.
const isLongOrder = theirs => {
  const { press, card } = theirs;
  if (press && press.kind !== 'order') return false;
  if (!press && !isOrdering(theirs)) return false;
  const since = press?.pressedAt ?? placingSince(theirs, card.suggestion.id);
  return Date.now() - since >= PRESS_FOR;
};
const pollEvery = theirs => {
  if (isLongOrder(theirs)) return LONG_ORDER_POLL;
  return theirs.press ? PRESS_POLL : theirs.card?.pollAfterMs;
};

const noticeKey = ({ suggestion_id: id, code }) => `${id || 'unknown'}:${code}`;
const isHidden = (theirs, notice) =>
  theirs.hiddenNotices.includes(noticeKey(notice)) ||
  (!!notice.suggestion_id &&
    !!LocalStorage.getFlag(
      HIDDEN_NOTICES,
      theirs.accountId,
      noticeKey(notice)
    ));
const hide = (theirs, notice) => {
  const key = noticeKey(notice);
  if (notice.suggestion_id) {
    tryTo(() => LocalStorage.setFlag(HIDDEN_NOTICES, theirs.accountId, key));
  }
  theirs.hiddenNotices.push(key);
  theirs.lines = theirs.lines.filter(line => noticeKey(line) !== key);
};

const isWorthKeeping = session =>
  !!session.busy ||
  !!session.press ||
  !!session.sent ||
  !!session.unsure ||
  !!session.moving ||
  !!session.lines.length ||
  isEditChanged(session.edit) ||
  session.question?.step === 'form';

const isShowingSomething = session =>
  !!session.edit ||
  !!session.press ||
  !!session.unsure ||
  (!!session.card && session.card.state !== 'none');

const forgetIfDone = session => {
  if (openIn.has(session) || isWorthKeeping(session)) return;
  clearTimeout(questionTimers.get(session));
  sessions.delete(keyOf(session));
};

/**
 * The state behind the suggestion card: reads and polls it, and makes sure one
 * press is one request.
 *
 * @param {Object} chat - refs or getters: accountId, userId, conversationId (empty
 *   when there is nothing to show a card for), lastMessageId, newestMessageId
 *   (the customer's), newestOfAllId (anybody's), newestReplyId (this person's, to
 *   the customer), isLastMine (the last message is such a reply),
 *   newestOfOthersId (a suggestion that a colleague sent),
 *   isReplyOnItsWay (from this browser), openQuestions (the ids of the messages
 *   that wait for a tap or a form), updatedAt
 */
export function useComvorSuggestion({
  accountId,
  userId,
  conversationId,
  lastMessageId,
  newestMessageId,
  newestOfAllId,
  newestReplyId,
  isLastMine,
  newestOfOthersId,
  isReplyOnItsWay,
  openQuestions,
  updatedAt,
}) {
  const session = ref(null);
  const isSettling = ref(false);
  const isNewCard = ref(false);
  const sentCount = ref(0);

  let pollTimer = null;
  let changeTimer = null;
  let settleTimer = null;
  let slowTimer = null;
  let polledFor = '';
  let polledSince = 0;

  const isCurrent = theirs => session.value === theirs;
  const pressKey = (theirs, id) => `${unref(userId)}:${theirs.accountId}:${id}`;
  const isTabHidden = () => document.visibilityState === 'hidden';
  const stopPolling = () => clearTimeout(pollTimer);

  // Until its messages are loaded, a chat may know only its last one.
  const newestKnown = () => unref(newestMessageId) || unref(lastMessageId) || 0;
  // The customer wrote, and no read since then was answered. The suggestion on
  // the card may be for the message before, so it cannot be sent.
  const isBehind = theirs =>
    isCurrent(theirs) && unref(newestMessageId) > theirs.readUpTo;
  // This person answered, and no read that began after that was answered: a Send
  // now would be a second answer. An own reply that is older than a message known
  // before is no news: the history loads after the last message.
  const isReplyNews = theirs =>
    isCurrent(theirs) &&
    (theirs.replies > theirs.readUpToReplies ||
      unref(newestReplyId) > theirs.readUpToAny);
  const isOutdated = theirs => isBehind(theirs) || isReplyNews(theirs);
  // The customer answered with a button, and no read since then was answered.
  const isTapNews = theirs => theirs.tappedAt > theirs.readAt;

  const call = async (theirs, id, action, body) => {
    try {
      return await comvorSuggestions.press(
        theirs.conversationId,
        id,
        action,
        body
      );
    } catch (error) {
      noteTooMany(theirs, error);
      throw error;
    }
  };

  // --- what a press came to ---

  const closeQuestion = theirs => {
    clearTimeout(questionTimers.get(theirs));
    theirs.question = null;
  };

  const closeQuestionLater = (theirs, delay) => {
    clearTimeout(questionTimers.get(theirs));
    questionTimers.set(
      theirs,
      setTimeout(() => closeQuestion(theirs), delay)
    );
  };

  const ask = (theirs, { id, isSent, canSaveNote }) => {
    theirs.question = {
      id,
      isSent,
      canSaveNote,
      step: 'reason', // reason, offer, form, saved
      reason: '',
      note: null,
      error: '',
      isSaving: false,
    };
    closeQuestionLater(theirs, ASK_FOR);
  };

  // The suggestion is gone and was not sent. Text a person typed stays.
  const keepTypedText = (theirs, extra = {}) => {
    theirs.edit = hasTypedText(theirs.edit)
      ? { ...theirs.edit, ...extra }
      : null;
  };

  const endUnsure = (theirs, { id }) => {
    theirs.press = null;
    theirs.unsure = hasTypedText(theirs.edit) ? null : { id };
    keepTypedText(theirs, { isUnsure: true });
  };

  // A later answer can still tell what a press came to.
  const endDoubt = (theirs, card) => {
    const isAbout = id => [card.refusedId, card.suggestion?.id].includes(id);
    if (theirs.unsure && isAbout(theirs.unsure.id)) theirs.unsure = null;
    if (theirs.edit?.isUnsure && isAbout(theirs.edit.id)) {
      theirs.edit.isUnsure = false;
    }
  };

  // At once, or when the person is back in this chat.
  const tellSent = theirs => {
    const { sent } = theirs;
    theirs.sent = null;
    if (Date.now() - sent.pressedAt > Math.max(LATE_FOR, followFor(sent)))
      return;
    if (sent.isCorrected) ask(theirs, { ...sent, isSent: true });
    sentCount.value += 1;
  };

  // comvor-api names only the last press that ended.
  const isNewerEnded = (theirs, press, { refusedId }) =>
    !!refusedId ||
    (isCurrent(theirs) && unref(newestOfOthersId) > press.othersUpTo);
  // Whether a refusal since the last look would still be known.
  const isFollowed = (theirs, press, card) => {
    const unseenFor = Date.now() - press.seenAt;
    if (unseenFor <= PRESS_FOR) return true;
    return unseenFor <= seenFor(press) && !isNewerEnded(theirs, press, card);
  };

  const settlePress = (theirs, card, askedAt) => {
    const { press } = theirs;
    if (!press) return;

    const isAboutPress = card.suggestion?.id === press.id;
    if (card.state === 'sending' && isAboutPress) {
      press.isAccepted = true;
      press.seenAt = askedAt;
      return;
    }

    theirs.press = null;
    if (card.refusedId === press.id) {
      keepTypedText(theirs);
    } else if (card.state === 'ready' && isAboutPress) {
      // Given back: the card, or the edit, is simply there again.
    } else if (
      card.isUnknown ||
      !press.isAccepted ||
      !isFollowed(theirs, press, card)
    ) {
      endUnsure(theirs, press);
    } else {
      theirs.edit = null;
      theirs.sent = press;
    }
  };

  // "Nothing was sent" is over with the next press, an order that was placed is not.
  const dropLines = (theirs, exceptId) => {
    theirs.lines = theirs.lines.filter(
      line => line.order_placed || line.suggestion_id === exceptId
    );
  };

  const keepLine = (theirs, { notice, refusedId }) => {
    dropLines(theirs, refusedId);
    if (!isAlwaysTold(notice) || isHidden(theirs, notice)) return;
    if (!pressed().includes(pressKey(theirs, refusedId))) return;
    const line = { ...notice, keptAt: Date.now() };
    const at = theirs.lines.findIndex(
      ({ suggestion_id: id }) => id === refusedId
    );
    if (at < 0) theirs.lines.push(line);
    else theirs.lines[at] = line;
  };

  const apply = (theirs, card, askedAt = Date.now()) => {
    theirs.isLoaded = true;
    theirs.failure = '';
    theirs.isExpired = false;
    theirs.misses = 0;
    endDoubt(theirs, card);
    settlePress(theirs, card, askedAt);
    // comvor-api names a press for a while only. What it said last stays beside
    // the typed words: the order may have been placed.
    if (!card.isUnknown && theirs.edit && card.refusedId === theirs.edit.id) {
      theirs.edit.notice = card.notice;
    }
    if (theirs.edit) theirs.edit.isCutOff = false;
    if (card.state !== 'sending') endPlacing(theirs);
    keepLine(theirs, card);
    if (theirs.sent && isCurrent(theirs)) tellSent(theirs);
    theirs.card = card;
  };

  // --- reading and polling ---

  // What a press came to is only told for a while, so a press is followed in a
  // hidden tab as well.
  const isResting = theirs => isTabHidden() && !theirs.press;

  const readLater = (theirs, delay) => {
    stopPolling();
    // eslint-disable-next-line no-use-before-define
    pollTimer = setTimeout(() => read(theirs), delay);
  };

  const schedule = theirs => {
    if (!isCurrent(theirs)) return;
    stopPolling();
    if (isResting(theirs) || theirs.busy) return;

    const retryAfter = isOrdering(theirs)
      ? Math.min(theirs.misses * RETRY_AFTER, RETRY_AT_MOST)
      : RETRY_AFTER;
    const delay =
      (theirs.misses && retryAfter) ||
      pollEvery(theirs) ||
      (Date.now() - theirs.tappedAt < TAP_TAKES && RETRY_AFTER);
    if (!delay) {
      polledFor = '';
      return;
    }

    const { state, suggestion, notice } = theirs.card || {};
    const sendingId =
      theirs.press?.id || (state === 'sending' && suggestion.id);
    const subject = sendingId
      ? `sending:${sendingId}`
      : `${state}:${notice?.suggestion_id}:${unref(lastMessageId)}`;
    if (subject !== polledFor) {
      polledFor = subject;
      polledSince = Date.now();
    }

    const pollFor =
      (sendingId && followFor(theirs.press || suggestion)) ||
      (state === 'none' && Infinity) ||
      WRITING_FOR;
    if (Date.now() - polledSince + delay > pollFor) {
      theirs.isExpired = true;
      if (sendingId) theirs.failure = 'UNREACHABLE';
      return;
    }
    readLater(theirs, delay);
  };

  // This chat is not on the screen any more, or it is resolved. What a press in
  // it came to is still asked for, as long as that is told.
  const follow = theirs => {
    clearTimeout(followTimers.get(theirs));
    const { press } = theirs;
    // After a log-out it belongs to someone who is gone.
    if (sessions.get(keyOf(theirs)) !== theirs || theirs.busy) return;
    const delay = pollEvery(theirs);
    if (!press || Date.now() + delay - press.pressedAt > followFor(press)) {
      forgetIfDone(theirs);
      return;
    }

    // Like in the open chat: an order goes on without us, a missing chat does not.
    const isOver = status =>
      status === 404 || (press.kind !== 'order' && NOT_FOR_US.includes(status));
    const look = async () => {
      if (pauseOf(theirs)) {
        follow(theirs);
        return;
      }
      const askedAt = Date.now();
      const ticket = Symbol('read');
      theirs.reading = ticket;
      let card = null;
      let status = 0;
      try {
        const { data } = await comvorSuggestions.read(theirs.conversationId);
        card = readCard(data);
      } catch (error) {
        noteTooMany(theirs, error);
        status = error?.response?.status;
        noteTurnedAway(theirs, status);
      }
      // It is open again, and read there.
      if (theirs.reading !== ticket) return;
      theirs.reading = null;
      if (card) apply(theirs, card, askedAt);
      else if (isOver(status)) endUnsure(theirs, press);
      follow(theirs);
    };
    followTimers.set(theirs, setTimeout(look, delay));
  };

  // The account or the chat is left alone. If the chat was just opened, or if
  // someone wrote, it is read when that ends.
  const waitForPause = (theirs, { until, failure }) => {
    const isNews = isOutdated(theirs);
    const isDue = isNews || isTapNews(theirs) || isOrdering(theirs);
    if (isDue || !theirs.isLoaded) theirs.isOverdue = true;
    if (theirs.isOverdue) readLater(theirs, until - Date.now());
    theirs.isLoaded = true; // what was kept here may show
    theirs.readAgain = false;
    if (isOrdering(theirs)) return;
    // Neither "Sending" for minutes, nor a Send that is off without a reason.
    if (theirs.press || (isNews && theirs.card?.state === 'ready')) {
      theirs.failure = failure;
    }
  };

  const missed = (theirs, status) => {
    if (status === 404) {
      if (theirs.press) endUnsure(theirs, theirs.press);
      else keepTypedText(theirs, { isCutOff: true });
      theirs.card = EMPTY_CARD;
      theirs.isLoaded = true;
      theirs.failure = '';
      return;
    }

    const pause = pauseOf(theirs);
    // "Please don't place the order yourself" stays until the order ended.
    if (isOrdering(theirs)) {
      theirs.misses += 1;
      if (pause) waitForPause(theirs, pause);
      else schedule(theirs);
      return;
    }

    const isShowing = isShowingSomething(theirs);
    if (pause) {
      theirs.isLoaded = true;
      if (isShowing) theirs.failure = pause.failure;
      // Twice more, each time when the wait is over.
      theirs.misses += 1;
      if (status === 429 && theirs.misses <= 2) {
        theirs.isOverdue = true;
        waitForPause(theirs, pause);
      }
      return;
    }

    // A few more tries by itself, then the person decides. Without a card
    // there is nothing to decide about, but a new message may well get one.
    const isNews = isOutdated(theirs) || isTapNews(theirs);
    if (isNews || isShowing) {
      theirs.misses += 1;
      if (theirs.misses <= (isNews ? 2 : 1)) {
        schedule(theirs);
        return;
      }
      theirs.misses = 0;
    }
    if (isShowing) {
      theirs.failure = failureOf(status);
    } else if (
      !theirs.isLoaded &&
      theirs.openingRetries < OPENING_RETRIES.length
    ) {
      readLater(theirs, OPENING_RETRIES[theirs.openingRetries]);
      theirs.openingRetries += 1;
    } else if (
      !NOT_FOR_US.includes(status) &&
      Date.now() - polledSince < LATE_FOR
    ) {
      schedule(theirs);
    }
  };

  // Only a person who asks for it does not wait until a pause is over.
  async function read(theirs = session.value, { isAsked = false } = {}) {
    if (!theirs || !isCurrent(theirs) || isResting(theirs)) return;
    // The answer to the press is on its way, and a read follows it.
    if (theirs.busy) return;
    const pause = !isAsked && pauseOf(theirs);
    if (pause) {
      waitForPause(theirs, pause);
      return;
    }
    if (theirs.reading) {
      theirs.readAgain = true;
      return;
    }

    stopPolling();
    clearTimeout(changeTimer);
    changeTimer = null;
    const readUpTo = newestKnown();
    const readUpToAny = unref(newestOfAllId);
    const readUpToReplies = theirs.replies;
    // Not when it was answered: the computer can sleep in between.
    const askedAt = Date.now();
    const ticket = Symbol('read');
    theirs.reading = ticket;
    theirs.readAgain = false;
    theirs.isOverdue = false;
    let card = null;
    let status = 0;
    try {
      const { data } = await comvorSuggestions.read(theirs.conversationId);
      card = readCard(data);
    } catch (error) {
      noteTooMany(theirs, error);
      status = error?.response?.status;
      noteTurnedAway(theirs, status);
    }
    // A press started, or the chat was left, since this was asked: too old.
    if (theirs.reading !== ticket) return;
    theirs.reading = null;

    if (card) {
      answeredAccounts.add(theirs.accountId);
      pauses.delete(theirs.accountId);
      pauses.delete(keyOf(theirs));
      Object.assign(theirs, { readUpTo, readUpToAny, readUpToReplies });
      theirs.readAt = askedAt;
      apply(theirs, card, askedAt);
      schedule(theirs);
    } else {
      missed(theirs, status);
    }
    if (theirs.readAgain) read(theirs);
  }

  const readFresh = options => {
    polledFor = '';
    session.value.misses = 0;
    read(session.value, options);
  };

  const readSoon = () => {
    changeTimer ??= setTimeout(() => {
      changeTimer = null;
      read();
    }, CHANGES_TAKE);
  };

  // After a failure only the person asks again, or a new message does. One that
  // came during the press found it busy, and is read about now.
  const continueAfter = theirs => {
    const isDue = isOutdated(theirs) && !theirs.press?.isAccepted;
    if (theirs.readAgain || isDue) read(theirs);
    else if (!theirs.failure) schedule(theirs);
  };
  const endPress = theirs => {
    const goOn = openIn.get(theirs) || follow;
    goOn(theirs);
  };

  // --- which chat ---

  const leave = theirs => {
    if (!theirs) return;
    stopPolling();
    clearTimeout(changeTimer);
    changeTimer = null;
    // Another card may show the same chat by now.
    if (openIn.get(theirs) !== continueAfter) return;
    openIn.delete(theirs);
    theirs.reading = null;
    theirs.misses = 0;
    follow(theirs);
    forgetIfDone(theirs);
  };

  const enter = () => {
    const id = unref(conversationId);
    if (!id) {
      session.value = null;
      return;
    }
    const key = `${unref(accountId)}:${id}`;
    if (!sessions.has(key)) {
      sessions.set(key, newSession(unref(accountId), id));
    }
    const theirs = sessions.get(key);
    session.value = theirs;
    openIn.set(theirs, continueAfter);
    clearTimeout(followTimers.get(theirs));
    theirs.reading = null;
    // What was kept is old: it shows once it was read again. The line about an
    // order that was placed shows at once.
    theirs.isLoaded = false;
    theirs.lines = theirs.lines.filter(
      line => line.order_placed && Date.now() - line.keptAt < LINE_FOR
    );
    theirs.openingRetries = 0;
    theirs.readUpTo ??= newestKnown();
    theirs.readUpToAny ??= unref(newestOfAllId);
    readFresh();
  };

  watch(
    [
      () => `${unref(accountId)}:${unref(conversationId)}`,
      () => unref(lastMessageId),
      () => unref(newestMessageId),
      () => unref(isReplyOnItsWay),
      () => unref(updatedAt),
      () => unref(openQuestions).join(),
    ],
    (
      [chat, last, newest, isOnItsWay, updated, open],
      [
        previousChat,
        previousLast,
        previousNewest,
        wasOnItsWay,
        wasUpdated,
        wasOpen,
      ] = []
    ) => {
      if (chat !== previousChat) {
        leave(session.value);
        enter();
        return;
      }
      const theirs = session.value;
      if (!theirs) return;
      // Accepted, or failed: comvor-api is asked before a Send is offered again.
      // An own reply can also arrive after a newer message. It stands last then,
      // where history never does.
      const isReplied =
        (wasOnItsWay && !isOnItsWay) ||
        (last < previousLast && unref(isLastMine));
      if (isReplied) theirs.replies += 1;
      const isNews =
        isReplied ||
        (newest !== previousNewest && isBehind(theirs)) ||
        (last !== previousLast && isReplyNews(theirs));
      // The customer answered with a button, and the chat has no new message.
      const stillOpen = open.split(',');
      const isTapped =
        !!wasOpen && wasOpen.split(',').some(id => !stillOpen.includes(id));
      if (isTapped) theirs.tappedAt = Date.now();
      if (isNews || isTapped) {
        theirs.misses = 0;
        polledFor = '';
      }
      if (isNews || last !== previousLast) read();
      else if (isTapped || updated !== wasUpdated) readSoon();
    },
    { immediate: true }
  );

  const onVisibilityChange = () => {
    if (!session.value) return;
    if (!isTabHidden()) readFresh();
    else if (!session.value.press) stopPolling();
  };
  const close = () => {
    leave(session.value);
    session.value = null;
  };
  onMounted(() => {
    document.addEventListener('visibilitychange', onVisibilityChange);
    emitter.on(CHATWOOT_RESET, close);
  });
  onBeforeUnmount(() => {
    document.removeEventListener('visibilitychange', onVisibilityChange);
    emitter.off(CHATWOOT_RESET, close);
    clearTimeout(settleTimer);
    clearTimeout(slowTimer);
    close();
  });

  // --- what to show ---

  const suggestion = computed(() => session.value?.card?.suggestion || null);
  const edit = computed(() => session.value?.edit || null);
  const question = computed(() => session.value?.question || null);

  const isSending = computed(
    () => !!session.value?.press || session.value?.card?.state === 'sending'
  );
  const isReplying = computed(
    () =>
      !!session.value && (unref(isReplyOnItsWay) || isReplyNews(session.value))
  );
  // The suggestion being edited still waits for a person.
  const isEditLive = computed(
    () =>
      !!edit.value &&
      (!!session.value.press || suggestion.value?.id === edit.value.id)
  );

  const lines = computed(() => session.value?.lines || []);
  // A Send that may have gone out. Beside it, "nothing was sent" about an earlier
  // one would make a person answer twice.
  const doubtfulId = computed(() => {
    const { failure, press, unsure } = session.value || {};
    const { isUnsure, id } = edit.value || {};
    return (failure && press?.id) || unsure?.id || (isUnsure && id);
  });
  watch([doubtfulId, () => lines.value.length], ([id]) => {
    if (id) dropLines(session.value, id);
  });
  // What the card itself says. A kept line stands above it.
  const cardNotice = computed(() => {
    const { isLoaded, card } = session.value || {};
    const current = isLoaded && card?.notice;
    if (!current || ['none', 'writing'].includes(card.state)) return null;
    const key = noticeKey(current);
    const isLine = lines.value.some(line => noticeKey(line) === key);
    return isLine || isHidden(session.value, current) ? null : current;
  });
  // With nothing below them, the last line is drawn as the card.
  const alone = computed(() => (lines.value.length ? 'notice' : 'none'));
  const view = computed(() => {
    const current = session.value;
    if (!current) return 'none';
    if (question.value?.step === 'form') return 'form';
    if (
      !current.isLoaded &&
      !current.busy &&
      !current.press &&
      !current.failure
    ) {
      return alone.value;
    }
    // An order on its way says so, also when its words were edited.
    const isPlacing =
      isSending.value &&
      isEditLive.value &&
      edit.value.kind === 'order' &&
      !current.failure;
    if (edit.value && !isPlacing) return 'edit';
    if (current.unsure) return 'unsure';
    if (current.failure) return 'failed';

    const { state } = current.card || EMPTY_CARD;
    if (isSending.value) {
      return suggestion.value?.kind === 'order' ? 'placing' : 'card';
    }
    if (state === 'ready') return 'card';
    if (state === 'notice' && cardNotice.value) return 'notice';
    if (question.value) return question.value.step;
    if (state === 'writing' && !current.isExpired) return 'writing';
    return alone.value;
  });

  const isSlow = ref(false);
  const placingId = computed(() =>
    view.value === 'placing'
      ? session.value.press?.id || suggestion.value.id
      : null
  );
  watch(
    [session, placingId],
    ([theirs, id]) => {
      clearTimeout(slowTimer);
      const left = id
        ? placingSince(theirs, id) + SLOW_AFTER - Date.now()
        : Infinity;
      isSlow.value = left <= 0;
      if (!id || isSlow.value) return;
      slowTimer = setTimeout(() => {
        isSlow.value = true;
      }, left);
    },
    { immediate: true }
  );

  const notice = computed(
    () =>
      cardNotice.value || (view.value === 'notice' ? lines.value.at(-1) : null)
  );
  const linesAbove = computed(() =>
    lines.value.filter(line => line !== notice.value)
  );

  const settle = (delay = SETTLE) => {
    isSettling.value = true;
    clearTimeout(settleTimer);
    settleTimer = setTimeout(() => {
      isSettling.value = false;
      isNewCard.value = false;
    }, delay);
  };

  // A list of sources, not a source that returns a list: that one would start
  // over with every answer, also when nothing changed.
  let lastCardId = null;
  watch(
    [session, view, () => suggestion.value?.id, () => lines.value.length],
    ([, name, id]) => {
      isNewCard.value = name === 'card' && id !== lastCardId;
      if (name === 'card') lastCardId = id;
      settle(isNewCard.value ? SETTLE_NEW_CARD : SETTLE);
    },
    { immediate: true, flush: 'sync' }
  );

  // As for a new card: the buttons wait until a person can have read what came
  // into view.
  const hold = () => {
    isNewCard.value = true;
    settle(SETTLE_NEW_CARD);
  };

  // --- what a person can press ---

  const canSend = computed(
    () =>
      session.value?.card?.state === 'ready' &&
      !session.value.busy &&
      !session.value.press &&
      !session.value.failure &&
      !isBehind(session.value) &&
      !isReplying.value &&
      suggestion.value.can_reply === true &&
      (!edit.value || (isEditLive.value && hasSomethingToSend(edit.value)))
  );

  const send = async () => {
    if (isSettling.value || !canSend.value) return;
    const theirs = session.value;
    const { id, kind } = suggestion.value;
    const pressedAt = Date.now();
    notePress(pressKey(theirs, id));
    theirs.press = {
      id,
      kind,
      canSaveNote: theirs.card.canSaveNote,
      isCorrected: isCorrected(theirs.edit),
      isAccepted: false, // comvor-api said that it has it
      pressedAt,
      // When comvor-api was last asked and still working on it. Not when that was
      // answered: the computer can sleep in between.
      seenAt: pressedAt,
      othersUpTo: unref(newestOfOthersId),
    };
    theirs.busy = 'send';
    theirs.reading = null;
    theirs.readAgain = false;
    stopPolling();

    let refusal = null;
    try {
      await call(theirs, id, 'send', changesToSend(theirs.edit));
      theirs.press.isAccepted = true;
    } catch (error) {
      const status = error?.response?.status;
      if (status === 409) {
        refusal = readCard(error.response.data);
      } else {
        theirs.failure = failureOf(status);
        if (TURNED_AWAY.includes(status)) theirs.press = null;
      }
    }
    theirs.busy = '';

    if (refusal) {
      // This press did nothing. What an earlier one did stands in the message.
      theirs.press = null;
      keepTypedText(theirs);
      apply(theirs, refusal);
    }
    endPress(theirs);
  };

  const dismiss = async () => {
    const theirs = session.value;
    if (isSettling.value || theirs?.busy || view.value !== 'card') return;
    if (isSending.value) return;
    const { id } = suggestion.value;
    theirs.busy = 'dismiss';
    theirs.reading = null;
    theirs.readAgain = false;
    stopPolling();

    try {
      await call(theirs, id, 'dismiss');
      theirs.busy = '';
      ask(theirs, { id, isSent: false, canSaveNote: false });
      theirs.card = EMPTY_CARD;
      // It was given back after a press: nothing is left to tell.
      if (pressed().includes(pressKey(theirs, id))) {
        hide(theirs, { suggestion_id: id, code: 'action_failed' });
      }
      theirs.readAgain = true;
    } catch (error) {
      theirs.busy = '';
      const status = error?.response?.status;
      if (status === 409) apply(theirs, readCard(error.response.data));
      else theirs.failure = failureOf(status);
    }
    endPress(theirs);
  };

  const startEdit = () => {
    if (isSettling.value || session.value.busy || isSending.value) return;
    session.value.edit = {
      ...openEdit(suggestion.value),
      readUpTo: session.value.readUpTo,
    };
  };

  const closeEdit = () => {
    const theirs = session.value;
    if (isSettling.value || isSending.value) return;
    theirs.edit = null;
    // The change was refused, not the suggestion.
    if (theirs.failure === 'BROKEN') theirs.failure = '';
  };

  // Ends an edit that cannot be sent, and gives back what was in it. If it may
  // have been sent, a line goes on saying so, and one read tries to find out.
  const takeEdit = () => {
    const theirs = session.value;
    const left = theirs.edit;
    theirs.edit = null;
    if (theirs.press) {
      endUnsure(theirs, theirs.press);
      left.isUnsure = true;
      theirs.failure = '';
      theirs.card = EMPTY_CARD;
      readFresh();
    }
    return left;
  };

  const hideUnsure = () => {
    if (!isSettling.value) session.value.unsure = null;
  };

  const hideNotice = (which = notice.value) => {
    if (!isSettling.value) hide(session.value, which);
  };

  const pickReason = async reason => {
    const theirs = session.value;
    const asked = theirs.question;
    if (isSettling.value || asked.reason) return;
    asked.reason = reason;
    clearTimeout(questionTimers.get(theirs));

    let draft = null;
    try {
      const { data } = await call(theirs, asked.id, 'reason', { reason });
      draft = asked.canSaveNote ? data?.note_draft : null;
    } catch (error) {
      if (theirs.question !== asked) return;
      if (error?.response?.status !== 409) {
        asked.reason = '';
        closeQuestionLater(theirs, ASK_FOR);
        return;
      }
    }
    if (theirs.question !== asked) return;
    if (draft) {
      asked.note = { title: draft.title || '', content: draft.content || '' };
      asked.step = 'offer';
    } else {
      closeQuestionLater(theirs, 700);
    }
  };

  const openNote = () => {
    if (!isSettling.value) question.value.step = 'form';
  };

  const saveNote = async () => {
    const theirs = session.value;
    const asked = theirs.question;
    const title = asked.note.title.trim();
    const content = asked.note.content.trim();
    if (isSettling.value || asked.isSaving || !title || !content) return;
    asked.isSaving = true;
    asked.error = '';

    try {
      await call(theirs, asked.id, 'note', { title, content });
      if (theirs.question !== asked) return;
      asked.step = 'saved';
      closeQuestionLater(theirs, 3 * SECOND);
    } catch (error) {
      const status = error?.response?.status;
      asked.error = { 422: 'TOO_LONG', 403: 'NOT_ALLOWED' }[status];
      asked.error = asked.error || 'NOT_SAVED';
    }
    asked.isSaving = false;
  };

  return {
    view,
    session,
    suggestion,
    edit,
    notice,
    linesAbove,
    question,
    isSending,
    isSlow,
    isReplying,
    isEditLive,
    isSettling,
    settle,
    hold,
    isNewCard,
    sentCount,
    canSend,
    send,
    dismiss,
    startEdit,
    closeEdit,
    takeEdit,
    tryAgain: () => readFresh({ isAsked: true }),
    hideUnsure,
    hideNotice,
    pickReason,
    openNote,
    closeQuestion: () => {
      if (!isSettling.value) closeQuestion(session.value);
    },
    saveNote,
  };
}
