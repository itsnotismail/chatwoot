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
import { LocalStorage } from 'shared/helpers/localStorage';
import {
  EMPTY_CARD,
  changesToSend,
  hasSomethingToSend,
  isCorrected,
  isEditChanged,
  isTextChanged,
  openEdit,
  readCard,
} from 'dashboard/helper/comvorSuggestionHelper';

const SECOND = 1000;
// How long a press is followed. After a longer gap its outcome is not known:
// a refusal is only reported for a while.
const PRESS_FOR = 90 * SECOND;
const WRITING_FOR = 150 * SECOND;
// comvor-api says itself when to stop asking for a suggestion that is late. This
// is for when it does not answer.
const LATE_FOR = 10 * 60 * SECOND;
const PRESS_POLL = 2 * SECOND;
const RETRY_AFTER = 3 * SECOND;
// A changed chat is read this much later. One message of a customer changes the
// chat several times, and this makes one read of all of them.
const CHANGES_TAKE = 1 * SECOND;
const ASK_FOR = 30 * SECOND;
const NOTHING_HERE_FOR = 5 * 60 * SECOND;
const NO_ANSWER_FOR = 60 * SECOND;
// A press meant for what was here a moment ago must not land on what is here
// now: a double click on Edit would otherwise press the Send that replaces it.
const SETTLE_NEW_CARD = 900;
const SETTLE = 500;
const HIDDEN_NOTICES = 'comvorHiddenNotices';

// What is going on in each chat. It outlives the component, so that a press
// that is still on its way, and text a person typed, are there again after
// they looked at another chat. Every answer goes to the chat that asked.
const sessions = new Map();

// Which accounts ever had an answer. One that never had is asked only now and
// then, so an account without suggestions makes no stream of failing calls.
const answeredAccounts = new Set();
// Until when an account, or one chat of an account that did have an answer, is
// left alone.
const pausedUntil = new Map();

const questionTimers = new WeakMap();

const newSession = (accountId, conversationId) =>
  reactive({
    accountId,
    conversationId,
    card: null,
    isLoaded: false, // the card was read since this chat was opened
    readUpTo: null, // the newest message when the last answered read began
    failure: '', // UNREACHABLE, TOO_MANY, BROKEN
    isExpired: false, // asked for as long as it makes sense
    misses: 0,
    reading: null,
    readAgain: false,
    busy: '', // the press whose answer is not back yet: send, dismiss
    press: null, // a Send whose outcome is not known yet
    unsure: null, // a Send whose outcome cannot be known any more
    edit: null,
    moving: null, // an edit whose text is on its way to the reply box
    question: null, // after a press: what was wrong, and the note
    hiddenNotices: [],
  });

const keyOf = theirs => `${theirs.accountId}:${theirs.conversationId}`;

const isPaused = theirs =>
  [theirs.accountId, keyOf(theirs)].some(
    key => pausedUntil.get(key) > Date.now()
  );

const failureOf = status =>
  ({ 429: 'TOO_MANY', 400: 'BROKEN' })[status] || 'UNREACHABLE';

// With these a press was turned away before anything was done.
const TURNED_AWAY = [400, 401, 403, 404, 429];

const isWorthKeeping = session =>
  !!session.busy ||
  !!session.press ||
  !!session.unsure ||
  !!session.moving ||
  isEditChanged(session.edit) ||
  session.question?.step === 'form';

const isShowingSomething = session =>
  !!session.edit ||
  !!session.press ||
  !!session.unsure ||
  (!!session.card && session.card.state !== 'none');

/**
 * The state behind the suggestion card: reads and polls it, and makes sure one
 * press is one request.
 *
 * @param {Object} chat - refs or getters: accountId, conversationId (empty
 *   when there is nothing to show a card for), lastMessageId, newestMessageId
 *   (the customer's), updatedAt
 */
export function useComvorSuggestion({
  accountId,
  conversationId,
  lastMessageId,
  newestMessageId,
  updatedAt,
}) {
  const session = ref(null);
  const isSettling = ref(false);
  const isNewCard = ref(false);
  const sentCount = ref(0);

  let pollTimer = null;
  let changeTimer = null;
  let settleTimer = null;
  let polledFor = '';
  let polledSince = 0;

  const isCurrent = theirs => session.value === theirs;
  const isTabHidden = () => document.visibilityState === 'hidden';
  const stopPolling = () => clearTimeout(pollTimer);

  // Until its messages are loaded, a chat may know only its last one.
  const newestKnown = () => unref(newestMessageId) || unref(lastMessageId) || 0;
  // The customer wrote, and no read since then was answered. The suggestion on
  // the card may be for the message before, so it cannot be sent.
  const isBehind = theirs =>
    isCurrent(theirs) && unref(newestMessageId) > theirs.readUpTo;

  const call = (theirs, id, action, body) =>
    comvorSuggestions.press(theirs.conversationId, id, action, body);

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
    theirs.edit = isTextChanged(theirs.edit)
      ? { ...theirs.edit, ...extra }
      : null;
  };

  const endUnsure = (theirs, { id }) => {
    theirs.press = null;
    theirs.unsure = isTextChanged(theirs.edit) ? null : { id };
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

  const settlePress = (theirs, card) => {
    const { press } = theirs;
    if (!press) return;

    const isAboutPress = card.suggestion?.id === press.id;
    if (card.state === 'sending' && isAboutPress) {
      press.seenAt = Date.now();
      return;
    }

    theirs.press = null;
    if (card.refusedId === press.id) {
      keepTypedText(theirs);
    } else if (card.state === 'ready' && isAboutPress) {
      // Given back: the card, or the edit, is simply there again.
    } else if (card.isUnknown || Date.now() - press.seenAt > PRESS_FOR) {
      endUnsure(theirs, press);
    } else {
      theirs.edit = null;
      if (press.isCorrected) ask(theirs, { ...press, isSent: true });
      if (isCurrent(theirs)) sentCount.value += 1;
    }
  };

  const apply = (theirs, card) => {
    theirs.isLoaded = true;
    theirs.failure = '';
    theirs.isExpired = false;
    theirs.misses = 0;
    endDoubt(theirs, card);
    settlePress(theirs, card);
    theirs.card = card;
  };

  // --- reading and polling ---

  const schedule = theirs => {
    if (!isCurrent(theirs)) return;
    stopPolling();
    if (isTabHidden() || theirs.busy) return;

    const delay =
      (theirs.misses && RETRY_AFTER) ||
      (theirs.press && PRESS_POLL) ||
      theirs.card?.pollAfterMs;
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
      (sendingId && PRESS_FOR) || (state === 'none' && Infinity) || WRITING_FOR;
    if (Date.now() - polledSince + delay > pollFor) {
      theirs.isExpired = true;
      if (sendingId) theirs.failure = 'UNREACHABLE';
      return;
    }
    // eslint-disable-next-line no-use-before-define
    pollTimer = setTimeout(() => read(theirs), delay);
  };

  const missed = (theirs, status) => {
    const isNothingHere = status === 404;
    const hasAnswered = answeredAccounts.has(theirs.accountId);
    if (isNothingHere || !hasAnswered) {
      pausedUntil.set(
        hasAnswered ? keyOf(theirs) : theirs.accountId,
        Date.now() + (isNothingHere ? NOTHING_HERE_FOR : NO_ANSWER_FOR)
      );
    }

    if (isNothingHere) {
      if (theirs.press) endUnsure(theirs, theirs.press);
      else keepTypedText(theirs, { isCutOff: true });
      theirs.card = EMPTY_CARD;
      theirs.isLoaded = true;
      theirs.failure = '';
      return;
    }

    // A few more tries by itself, then the person decides. Without a card
    // there is nothing to decide about, but a new message may well get one.
    // An account that never had an answer is paused, and tries nothing here.
    const isNewMessage = isBehind(theirs);
    const isShowing = isShowingSomething(theirs);
    if (isNewMessage || isShowing) {
      theirs.misses += 1;
      if (theirs.misses <= (isNewMessage ? 2 : 1)) {
        schedule(theirs);
        return;
      }
      theirs.misses = 0;
    }
    if (isShowing) theirs.failure = failureOf(status);
    else if (Date.now() - polledSince < LATE_FOR) schedule(theirs);
  };

  async function read(theirs = session.value) {
    if (!theirs || !isCurrent(theirs) || isTabHidden()) return;
    // The answer to the press is on its way, and a read follows it.
    if (theirs.busy) return;
    if (isPaused(theirs)) {
      theirs.isLoaded = true; // what was kept here may show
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
    const ticket = Symbol('read');
    theirs.reading = ticket;
    theirs.readAgain = false;
    let card = null;
    let status = 0;
    try {
      const { data } = await comvorSuggestions.read(theirs.conversationId);
      card = readCard(data);
    } catch (error) {
      status = error?.response?.status;
    }
    // A press started, or the chat was left, since this was asked: too old.
    if (theirs.reading !== ticket) return;
    theirs.reading = null;

    if (card) {
      answeredAccounts.add(theirs.accountId);
      theirs.readUpTo = readUpTo;
      apply(theirs, card);
      schedule(theirs);
    } else {
      missed(theirs, status);
    }
    if (theirs.readAgain) read(theirs);
  }

  const readFresh = () => {
    polledFor = '';
    session.value.misses = 0;
    read();
  };

  const readSoon = () => {
    changeTimer ??= setTimeout(() => {
      changeTimer = null;
      read();
    }, CHANGES_TAKE);
  };

  // --- which chat ---

  const leave = theirs => {
    if (!theirs) return;
    stopPolling();
    clearTimeout(changeTimer);
    changeTimer = null;
    theirs.reading = null;
    theirs.misses = 0;
    if (!isWorthKeeping(theirs)) {
      clearTimeout(questionTimers.get(theirs));
      sessions.delete(keyOf(theirs));
    }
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
    session.value = sessions.get(key);
    // What was kept is old: it shows once it was read again.
    session.value.isLoaded = false;
    session.value.readUpTo ??= newestKnown();
    readFresh();
  };

  watch(
    [
      () => `${unref(accountId)}:${unref(conversationId)}`,
      () => unref(lastMessageId),
      () => unref(newestMessageId),
      () => unref(updatedAt),
    ],
    (
      [chat, last, newest],
      [previousChat, previousLast, previousNewest] = []
    ) => {
      if (chat !== previousChat) {
        leave(session.value);
        enter();
        return;
      }
      if (!session.value) return;
      const hasWritten = newest !== previousNewest && isBehind(session.value);
      if (hasWritten) {
        session.value.misses = 0;
        polledFor = '';
      }
      if (hasWritten || last !== previousLast) read();
      else readSoon();
    },
    { immediate: true }
  );

  const onVisibilityChange = () => {
    if (isTabHidden()) stopPolling();
    else if (session.value) readFresh();
  };
  onMounted(() =>
    document.addEventListener('visibilitychange', onVisibilityChange)
  );
  onBeforeUnmount(() => {
    document.removeEventListener('visibilitychange', onVisibilityChange);
    clearTimeout(settleTimer);
    leave(session.value);
    session.value = null;
  });

  // --- what to show ---

  const suggestion = computed(() => session.value?.card?.suggestion || null);
  const edit = computed(() => session.value?.edit || null);
  const question = computed(() => session.value?.question || null);

  const isSending = computed(
    () => !!session.value?.press || session.value?.card?.state === 'sending'
  );
  // The suggestion being edited still waits for a person.
  const isEditLive = computed(
    () =>
      !!edit.value &&
      (!!session.value.press || suggestion.value?.id === edit.value.id)
  );

  const noticeKey = notice => String(notice.suggestion_id || 'unknown');
  const isHidden = notice =>
    session.value.hiddenNotices.includes(noticeKey(notice)) ||
    (!!notice.suggestion_id &&
      !!LocalStorage.getFlag(
        HIDDEN_NOTICES,
        session.value.accountId,
        noticeKey(notice)
      ));

  const notice = computed(() => {
    const current = session.value?.card?.notice;
    return current && !isHidden(current) ? current : null;
  });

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
      return 'none';
    }
    if (edit.value) return 'edit';
    if (current.unsure) return 'unsure';
    if (current.failure) return 'failed';

    const { state } = current.card || EMPTY_CARD;
    if (isSending.value) {
      return suggestion.value?.kind === 'order' ? 'placing' : 'card';
    }
    if (state === 'ready') return 'card';
    if (state === 'notice' && notice.value) return 'notice';
    if (question.value) return question.value.step;
    if (state === 'writing' && !current.isExpired) return 'writing';
    return 'none';
  });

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
    [session, view, () => suggestion.value?.id],
    ([, name, id]) => {
      isNewCard.value = name === 'card' && id !== lastCardId;
      if (name === 'card') lastCardId = id;
      settle(isNewCard.value ? SETTLE_NEW_CARD : SETTLE);
    },
    { immediate: true, flush: 'sync' }
  );

  // --- what a person can press ---

  const canSend = computed(
    () =>
      session.value?.card?.state === 'ready' &&
      !session.value.busy &&
      !session.value.press &&
      !session.value.failure &&
      !isBehind(session.value) &&
      suggestion.value.can_reply === true &&
      (!edit.value || (isEditLive.value && hasSomethingToSend(edit.value)))
  );

  // After a failure only the person asks again, or a new message does. One that
  // came during the press found it busy, and is read about now.
  const continueAfter = theirs => {
    if (isBehind(theirs) && !theirs.press?.seenAt) read(theirs);
    else if (!theirs.failure) schedule(theirs);
  };

  const send = async () => {
    if (isSettling.value || !canSend.value) return;
    const theirs = session.value;
    const { id, kind } = suggestion.value;
    theirs.press = {
      id,
      kind,
      canSaveNote: theirs.card.canSaveNote,
      isCorrected: isCorrected(theirs.edit),
      seenAt: 0, // when comvor-api last said that it is working on it
    };
    theirs.busy = 'send';
    theirs.reading = null;
    stopPolling();

    let refusal = null;
    try {
      await call(theirs, id, 'send', changesToSend(theirs.edit));
      theirs.press.seenAt = Date.now();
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
      // A 409 always means that nothing was done.
      theirs.press = null;
      keepTypedText(theirs);
      apply(theirs, refusal);
    }
    continueAfter(theirs);
  };

  const dismiss = async () => {
    const theirs = session.value;
    if (isSettling.value || theirs?.busy || view.value !== 'card') return;
    if (isSending.value) return;
    const { id } = suggestion.value;
    theirs.busy = 'dismiss';
    theirs.reading = null;
    stopPolling();

    try {
      await call(theirs, id, 'dismiss');
      theirs.busy = '';
      ask(theirs, { id, isSent: false, canSaveNote: false });
      theirs.card = EMPTY_CARD;
      read(theirs);
    } catch (error) {
      theirs.busy = '';
      const status = error?.response?.status;
      if (status === 409) apply(theirs, readCard(error.response.data));
      else theirs.failure = failureOf(status);
      continueAfter(theirs);
    }
  };

  const startEdit = () => {
    if (isSettling.value || session.value.busy || isSending.value) return;
    session.value.edit = openEdit(suggestion.value);
  };

  const closeEdit = () => {
    if (!isSettling.value && !isSending.value) session.value.edit = null;
  };

  const hideUnsure = () => {
    if (!isSettling.value) session.value.unsure = null;
  };

  const hideNotice = () => {
    if (isSettling.value) return;
    const key = noticeKey(notice.value);
    if (notice.value.suggestion_id) {
      LocalStorage.setFlag(HIDDEN_NOTICES, session.value.accountId, key);
    }
    session.value.hiddenNotices.push(key);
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
    question,
    isSending,
    isEditLive,
    isSettling,
    settle,
    isNewCard,
    sentCount,
    canSend,
    send,
    dismiss,
    startEdit,
    closeEdit,
    tryAgain: readFresh,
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
