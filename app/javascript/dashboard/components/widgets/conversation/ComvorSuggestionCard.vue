<script setup>
import {
  computed,
  nextTick,
  onBeforeUnmount,
  onMounted,
  ref,
  watch,
} from 'vue';
import { useI18n } from 'vue-i18n';
import { useMediaQuery, useResizeObserver } from '@vueuse/core';
import { useMapGetter, useStore } from 'dashboard/composables/store';
import { useComvorSuggestion } from 'dashboard/composables/useComvorSuggestion';
import { getTypingUsersText } from 'dashboard/helper/commons';
import {
  formatMinor,
  hasTypedText,
  isAlwaysTold,
  isTextIn,
  joinTextParts,
  noticeLook,
  splitBold,
  splitTokens,
} from 'dashboard/helper/comvorSuggestionHelper';
import {
  getEffectiveChannelType,
  removeSignature,
} from 'dashboard/helper/editorHelper';
import { REPLY_EDITOR_MODES } from 'dashboard/components/widgets/WootWriter/constants';
import { MESSAGE_STATUS, MESSAGE_TYPE } from 'shared/constants/messages';
import { BUS_EVENTS } from 'shared/constants/busEvents';
import { emitter } from 'shared/helpers/mitt';
import wootConstants from 'dashboard/constants/globals';
import types from 'dashboard/store/mutation-types';

import Button from 'dashboard/components-next/button/Button.vue';
import Checkbox from 'dashboard/components-next/checkbox/Checkbox.vue';
import Icon from 'dashboard/components-next/icon/Icon.vue';
import Spinner from 'dashboard/components-next/spinner/Spinner.vue';
import ComvorSuggestionOrder from './ComvorSuggestionOrder.vue';

// The AI's draft reply, above the reply box. It shows exactly what the customer
// will get, and nothing happens until a person presses the main button.
// Contract: docs/contracts/reply-suggestions.md in comvor-api.

const store = useStore();
const { t } = useI18n();

const currentChat = useMapGetter('getSelectedChat');
const accountId = useMapGetter('getCurrentAccountId');
const currentUserId = useMapGetter('getCurrentUserID');
const messageSignature = useMapGetter('getMessageSignature');
const getDraft = useMapGetter('draftMessages/get');
const getInbox = useMapGetter('inboxes/getInbox');
const getTypingUsers = useMapGetter('conversationTypingStatus/getUserList');

const conversationId = computed(() =>
  currentChat.value.status === wootConstants.STATUS_TYPE.RESOLVED
    ? null
    : currentChat.value.id
);
const messages = computed(() => currentChat.value.messages || []);
// Messages of this browser that are still on their way have a text id.
const isLastMessage = ({ id, message_type: type }) =>
  Number.isInteger(id) && type !== MESSAGE_TYPE.ACTIVITY;
const lastMessage = computed(() => messages.value.findLast(isLastMessage));
// By id, because messages may arrive in another order.
const newestIdOf = isCounted =>
  messages.value.reduce(
    (newest, message) =>
      Number.isInteger(message.id) && message.id > newest && isCounted(message)
        ? message.id
        : newest,
    0
  );
// Without private ones, as Rails tells comvor-api.
const newestMessageId = computed(() =>
  newestIdOf(
    message =>
      message.message_type === MESSAGE_TYPE.INCOMING && !message.private
  )
);
const isReply = message =>
  message.message_type === MESSAGE_TYPE.OUTGOING && !message.private;
// This person's, from here, another tab or the phone. A bot can have the same id.
const isMine = message =>
  isReply(message) &&
  message.sender?.id === currentUserId.value &&
  message.sender.type !== 'agent_bot';
const newestReplyId = computed(() => newestIdOf(isMine));
// A suggestion that a colleague sent. The id can be text.
const newestOfOthersId = computed(() =>
  newestIdOf(message => {
    const by = Number(message.content_attributes?.approved_by_user_id);
    return !!by && by !== currentUserId.value;
  })
);
const isReplyOnItsWay = computed(() =>
  messages.value.some(
    message => isReply(message) && message.status === MESSAGE_STATUS.PROGRESS
  )
);

// The messages with buttons, or a form, that the customer did not answer yet. An
// answer changes only that message.
const openQuestions = computed(() =>
  messages.value
    .filter(
      ({ content_type: type, content_attributes: attributes }) =>
        ['input_select', 'form'].includes(type) &&
        !attributes?.submitted_values?.length
    )
    .map(message => message.id)
);

const {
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
  tryAgain,
  hideUnsure,
  hideNotice,
  pickReason,
  openNote,
  closeQuestion,
  saveNote,
} = useComvorSuggestion({
  accountId,
  userId: currentUserId,
  conversationId,
  lastMessageId: computed(() => lastMessage.value?.id),
  newestMessageId,
  newestOfAllId: computed(() => newestIdOf(() => true)),
  newestReplyId,
  isLastMine: computed(() => !!lastMessage.value && isMine(lastMessage.value)),
  newestOfOthersId,
  isReplyOnItsWay,
  openQuestions,
  updatedAt: computed(() => currentChat.value.updated_at),
});

const root = ref(null);

// --- the reply box: while a person writes or picks an emoji there, and until
// comvor-api was asked after they sent it, the card folds to one line ---

const replyDraftKey = computed(
  () => `draft-${currentChat.value.id}-${REPLY_EDITOR_MODES.REPLY}`
);
const ownText = computed(() => {
  const draft = getDraft.value(replyDraftKey.value);
  if (!draft || !messageSignature.value) return draft.trim();

  const inbox = getInbox.value(currentChat.value.inbox_id) || {};
  return removeSignature(
    draft,
    messageSignature.value,
    getEffectiveChannelType(inbox.channel_type, inbox.medium || '')
  ).trim();
});

// The store keeps the last mode of a reply box that is gone, so follow the
// changes: a new reply box starts on Reply.
const isPrivateNote = ref(false);
const isUnfolded = ref(false);
const stopFollowing = store.subscribe(({ type, payload }) => {
  if (type !== `draftMessages/${types.SET_REPLY_EDITOR_MODE}`) return;
  isPrivateNote.value = payload.mode === REPLY_EDITOR_MODES.NOTE;
  isUnfolded.value = false;
});
onBeforeUnmount(stopFollowing);

let movedAt = 0;
const MOVING_TAKES = 1500;
watch(ownText, () => {
  if (Date.now() - movedAt > MOVING_TAKES) isUnfolded.value = false;
});

// A refusal of the order before this one. Only a "box" is drawn above a card.
const isBoxNotice = computed(
  () => !!notice.value && noticeLook(notice.value.code).box
);

const isEmojiMenuOpen = ref(false);
watch([session, isReplying], () => {
  isUnfolded.value = false;
});
// Not when it closes: a press on Show closes it too.
watch(isEmojiMenuOpen, isOpen => {
  if (isOpen) isUnfolded.value = false;
});

// The height where the classes in MessagesView and below begin.
const isLowWindow = useMediaQuery('(max-height: 560px)');
const isFolded = computed(() => {
  if (isUnfolded.value || isSending.value) return false;
  if (view.value === 'card' || (view.value === 'edit' && isEditLive.value)) {
    return (
      !!ownText.value ||
      isPrivateNote.value ||
      isReplying.value ||
      isEmojiMenuOpen.value
    );
  }
  // The rest stays while a person types. In a low window it would push the reply
  // box, and the menu with it, out of view.
  return (
    isEmojiMenuOpen.value &&
    isLowWindow.value &&
    (['edit', 'form'].includes(view.value) ||
      (view.value === 'notice' && isBoxNotice.value))
  );
});
watch(isFolded, () => settle(), { flush: 'sync' });

const shown = computed(() => (isFolded.value ? 'folded' : view.value));

// --- what the card says ---

const isExpanded = ref(false);
const showsWhy = ref(false);
const canExpand = ref(false);
const hasMoreBelow = ref(false);
const isScrollable = ref(false);
const showsTotal = ref(false);

// Beside an edit that cannot be sent, nothing of a suggestion is drawn: it is
// gone, and the next one is not what the person edits.
const drawn = computed(() =>
  shown.value === 'edit' && !isEditLive.value ? null : suggestion.value
);
const isOrder = computed(() => drawn.value?.kind === 'order');
const hasOrder = computed(() => !!drawn.value?.order);
const isOrderInView = computed(
  () => hasOrder.value && ['card', 'edit'].includes(shown.value)
);
const saidYes = computed(() => isOrder.value && drawn.value.said_yes?.trim());
// The line about the yes holds the same text.
const basedOn = computed(() =>
  shown.value === 'card' && !saidYes.value ? suggestion.value.based_on : ''
);
// While a person edits, the box they type in must stay the same element, also
// when the suggestion goes away: only the other parts leave then.
const parts = computed(() => {
  const isEditing = shown.value === 'edit';
  const source = isEditing ? edit.value.parts : suggestion.value?.customer_gets;
  // Words that were deleted are not sent.
  const isSent = part =>
    part.type !== 'text' || part.order_box || !!part.text.trim();
  return joinTextParts(
    (source || []).filter(
      part => isSent(part) || (isEditing && part.locked === false)
    )
  )
    .map((part, key) => ({
      ...part,
      key,
      isInput: isEditing && part.type === 'text' && part.locked === false,
    }))
    .filter(part => !isEditing || isEditLive.value || part.isInput);
});
// The pieces of an order that do not exist before the press are marked. In the
// AI's own words the same signs are only words.
const piecesOf = ({ text: whole, locked }) => {
  const order = isOrder.value && locked !== false ? drawn.value.order : null;
  return splitBold(whole).flatMap(({ text: piece, isBold }) =>
    splitTokens(piece, order).map(({ text, isToken }) => ({
      text,
      isBold,
      look: [
        'whitespace-pre-wrap',
        isBold && 'font-semibold',
        isToken && 'rounded bg-n-slate-4 px-1 text-n-slate-11',
      ],
    }))
  );
};
const totalText = computed(() =>
  hasOrder.value
    ? t('COMVOR_SUGGESTION.ORDER.TOTAL', {
        amount: formatMinor(
          drawn.value.order.total_minor,
          drawn.value.order.currency
        ),
      })
    : ''
);
const pickedActions = computed(() =>
  (suggestion.value?.actions || []).filter(action => action.picked)
);
const canEdit = computed(
  () =>
    suggestion.value?.editable === true && suggestion.value.can_reply === true
);

const textOf = said =>
  said ? said.message || t('COMVOR_SUGGESTION.NOTICE.UPDATE_APP') : '';
const noticeText = computed(() => textOf(notice.value));

// The suggestion being edited is gone. What was typed stays, without a Send.
const isNewComing = computed(() => {
  const { state, pollAfterMs } = session.value?.card || {};
  return (
    ['ready', 'writing', 'sending'].includes(state) ||
    (state === 'notice' && pollAfterMs > 0)
  );
});
const staleText = computed(() => {
  if (!edit.value || isEditLive.value) return '';
  if (edit.value.isUnsure) return t('COMVOR_SUGGESTION.NOTICE.UNSURE');
  if (edit.value.isCutOff) return t('COMVOR_SUGGESTION.NOTICE.UNREACHABLE');

  // Also beside the next suggestion: an order can be refused for its price.
  const { notice: told } = edit.value;
  const hasWritten = newestMessageId.value > edit.value.readUpTo;
  if (
    told?.code === 'customer_wrote_again' ||
    (told?.code === 'window_closed' && hasWritten)
  ) {
    return t('COMVOR_SUGGESTION.NOTICE.WROTE_AGAIN');
  }
  if (told || session.value.card.isUnknown) {
    return (
      [told?.title, told?.message].filter(Boolean).join(' ') ||
      t('COMVOR_SUGGESTION.NOTICE.UPDATE_APP')
    );
  }
  if (isNewComing.value) return t('COMVOR_SUGGESTION.NOTICE.WROTE_AGAIN');
  const last = messages.value.findLast(
    message => isLastMessage(message) && !message.private
  );
  if (last && last.message_type !== MESSAGE_TYPE.INCOMING) {
    return t('COMVOR_SUGGESTION.NOTICE.ALREADY_ANSWERED');
  }
  return hasWritten
    ? t('COMVOR_SUGGESTION.NOTICE.WROTE_AGAIN')
    : t('COMVOR_SUGGESTION.NOTICE.OUT_OF_DATE');
});

const failureText = computed(
  () =>
    ({
      UNREACHABLE: t('COMVOR_SUGGESTION.NOTICE.UNREACHABLE'),
      TOO_MANY: t('COMVOR_SUGGESTION.NOTICE.TOO_MANY'),
      BROKEN: t('COMVOR_SUGGESTION.NOTICE.BROKEN'),
    })[session.value?.failure] || ''
);
// The same press would only fail again.
const canTryAgain = computed(() => session.value?.failure !== 'BROKEN');

// The row below an edit that cannot be sent now.
const isLost = computed(
  () => !!failureText.value && (!!session.value.press || !!edit.value?.isUnsure)
);
const editText = computed(() =>
  [
    failureText.value || staleText.value,
    isLost.value && t('COMVOR_SUGGESTION.NOTICE.UNSURE'),
  ]
    .filter(Boolean)
    .join(' ')
);

// What became of earlier presses, above the card. An edit can say it below the
// typed words. In a low window the emoji menu needs the room.
const toldAbove = computed(() =>
  isEmojiMenuOpen.value && isLowWindow.value
    ? []
    : linesAbove.value.filter(
        line => shown.value !== 'edit' || !editText.value.includes(textOf(line))
      )
);

// With them, the card and the reply box do not fit on a phone either: the text of
// the card would get no room, with a Send below it. So they scroll there as in a
// low window. The class in MessagesView begins at the larger height.
const isTooLowForOne = useMediaQuery('(max-height: 720px)');
const isTooLowForTwo = useMediaQuery('(max-height: 860px)');
const isSqueezed = computed(() => {
  const count = toldAbove.value.length;
  if (!count || isLowWindow.value) return false;
  return count > 1 ? isTooLowForTwo.value : isTooLowForOne.value;
});

// Where the focus goes after a press. Safari does not focus a button that is
// clicked, so the press itself says it, not the button that had the focus.
let focusNext = '';
const press = (action, target) => {
  if (isSettling.value) return;
  focusNext = target;
  action();
  // Used by the change of view, if the press made one.
  nextTick(() => {
    focusNext = '';
  });
};

const unfold = () => {
  if (isSettling.value) return;
  isUnfolded.value = true;
};

// The states that are one line of text, with their buttons.
const line = computed(() => {
  switch (shown.value) {
    case 'writing':
      return { text: t('COMVOR_SUGGESTION.WRITING'), isBusy: true };
    case 'placing':
      return {
        text: t('COMVOR_SUGGESTION.PLACING'),
        more: isSlow.value ? t('COMVOR_SUGGESTION.PLACING_SLOW') : '',
        isBusy: true,
      };
    case 'folded':
      return {
        text: t('COMVOR_SUGGESTION.HIDDEN'),
        buttons: [{ label: t('COMVOR_SUGGESTION.SHOW'), run: unfold }],
      };
    case 'failed':
      return {
        text: failureText.value,
        buttons: canTryAgain.value
          ? [{ label: t('COMVOR_SUGGESTION.NOTICE.TRY_AGAIN'), run: tryAgain }]
          : [],
      };
    case 'unsure':
      return {
        text: t('COMVOR_SUGGESTION.NOTICE.UNSURE'),
        buttons: [
          isNewComing.value
            ? { label: t('COMVOR_SUGGESTION.NOTICE.SEE_NEW'), run: hideUnsure }
            : {
                label: t('COMVOR_SUGGESTION.DISMISS'),
                variant: 'ghost',
                run: hideUnsure,
              },
        ],
      };
    case 'notice':
      if (isBoxNotice.value) return null;
      return {
        title: notice.value.title,
        text: noticeText.value,
        buttons: noticeLook(notice.value.code).dismiss
          ? [
              {
                label: t('COMVOR_SUGGESTION.DISMISS'),
                variant: 'ghost',
                run: hideNotice,
              },
            ]
          : [],
      };
    case 'reason':
      return {
        text: question.value.isSent
          ? t('COMVOR_SUGGESTION.REASON.SENT')
          : t('COMVOR_SUGGESTION.REASON.DISMISSED'),
      };
    case 'offer':
      return {
        text: t('COMVOR_SUGGESTION.NOTE.OFFER'),
        buttons: [
          {
            label: t('COMVOR_SUGGESTION.NOTE.NO_THANKS'),
            variant: 'ghost',
            run: closeQuestion,
          },
          {
            label: t('COMVOR_SUGGESTION.NOTE.REVIEW'),
            variant: 'solid',
            run: () => press(openNote, 'form'),
          },
        ],
      };
    case 'saved':
      return { text: t('COMVOR_SUGGESTION.NOTE.SAVED') };
    default:
      return null;
  }
});

const reasons = computed(() => [
  { value: 'wrong_fact', label: t('COMVOR_SUGGESTION.REASON.WRONG_FACT') },
  { value: 'wrong_action', label: t('COMVOR_SUGGESTION.REASON.WRONG_ACTION') },
  { value: 'missing_info', label: t('COMVOR_SUGGESTION.REASON.MISSING_INFO') },
  { value: 'tone', label: t('COMVOR_SUGGESTION.REASON.TONE') },
  { value: 'other', label: t('COMVOR_SUGGESTION.REASON.OTHER') },
]);

const noteError = computed(
  () =>
    ({
      TOO_LONG: t('COMVOR_SUGGESTION.NOTE.TOO_LONG'),
      NOT_ALLOWED: t('COMVOR_SUGGESTION.NOTE.NOT_ALLOWED'),
      NOT_SAVED: t('COMVOR_SUGGESTION.NOTE.NOT_SAVED'),
    })[question.value?.error] || ''
);
const canSaveNote = computed(
  () =>
    !!question.value?.note?.title.trim() &&
    !!question.value.note.content.trim() &&
    !question.value.isSaving
);

// An order may take more room: the whole message should show before the press. In
// a very low window (a browser zoomed to 200 %) the card and the reply box do not
// fit together. There the card keeps its height, up to what fits below the header
// of the chat, and the two scroll (MessagesView).
const heightClass = computed(() => {
  if (line.value) return '';
  return [
    isOrderInView.value && !isSqueezed.value
      ? 'max-h-[64dvh]'
      : 'max-h-[48dvh]',
    '[@media(max-height:560px)]:max-h-[calc(100dvh-8rem)]',
  ];
});

const isShown = computed(() => shown.value !== 'none');

// --- typed text moves to the normal reply box ---

const putInReplyBox = text => {
  const before = getDraft.value(replyDraftKey.value);
  const joined = ownText.value ? `\n\n${text}` : text;
  movedAt = Date.now();
  isUnfolded.value = true;

  // On Private note, the Reply side is only its draft.
  if (isPrivateNote.value) {
    store.dispatch('draftMessages/set', {
      key: replyDraftKey.value,
      message: `${before}${joined}`,
    });
    return;
  }
  emitter.emit(BUS_EVENTS.INSERT_INTO_NORMAL_EDITOR, joined);
};

// The reply box saves its text half a second after the last key, and when
// another chat is opened. Seen there once, the text has arrived, whatever
// happens to it next. If it did not arrive in time (the reply box is recording
// audio, say), it comes back here, also in a chat that was left meanwhile, and
// goes again when the reply box saves it late.
const move = (theirs, left, text) => {
  const key = replyDraftKey.value;
  const draft = () => store.getters['draftMessages/get'](key);
  const before = draft();
  const hasArrived = () => draft() !== before && isTextIn(draft(), text);
  const isGivenBack = () => theirs.edit === left;

  const giveBack = () => {
    if (!theirs.moving) return;
    if (theirs.edit) {
      setTimeout(giveBack, MOVING_TAKES);
      return;
    }
    theirs.edit = left;
    theirs.moving = null;
  };
  theirs.moving = left;
  setTimeout(giveBack, MOVING_TAKES);

  const stopWatching = store.watch(
    () => hasArrived() || (!theirs.moving && !isGivenBack()),
    () => {
      stopWatching();
      if (isGivenBack() && left.text.trim() === text) theirs.edit = null;
      theirs.moving = null;
    },
    { flush: 'sync' }
  );
  putInReplyBox(text);
};

const leaveEdit = () => {
  if (isSettling.value) return;
  const theirs = session.value;
  const left = takeEdit();
  const text = left.text.trim();
  if (hasTypedText(left)) move(theirs, left, text);
};

const editButtons = computed(() => {
  const isTyped = hasTypedText(edit.value);
  const tryIt = {
    label: t('COMVOR_SUGGESTION.NOTICE.TRY_AGAIN'),
    run: tryAgain,
  };
  const leaveIt = {
    label: isTyped
      ? t('COMVOR_SUGGESTION.NOTICE.MOVE_TEXT')
      : t('COMVOR_SUGGESTION.DISMISS'),
    variant: 'solid',
    run: leaveEdit,
  };
  if (isLost.value) {
    const label = isTyped ? leaveIt.label : t('COMVOR_SUGGESTION.CLOSE');
    return [{ label, run: leaveEdit }, tryIt];
  }
  if (failureText.value && canTryAgain.value) return [tryIt];
  if (failureText.value && !isTyped) {
    return [
      {
        label: t('COMVOR_SUGGESTION.CANCEL'),
        run: () => press(closeEdit, 'edit'),
      },
    ];
  }
  if (!failureText.value && isNewComing.value) {
    leaveIt.label = t('COMVOR_SUGGESTION.NOTICE.SEE_NEW');
  }
  return [leaveIt];
});

// --- focus, keyboard, screen readers ---

const body = ref(null);
const total = ref(null);
const editButton = ref(null);

const textInput = () => root.value?.querySelector('textarea');

watch(
  [() => edit.value?.text, () => question.value?.note?.content, shown],
  async () => {
    await nextTick();
    const input = textInput();
    if (!input) return;
    input.style.height = 'auto';
    input.style.height = `${input.scrollHeight + 2}px`;
  }
);

// Enter that started on a button stays that one press: held down, it would
// press again, or type into the box that opened. It also stays inside the
// card, because the reply box listens for Enter on the whole page.
let isEnterFromButton = false;
const onEnter = event => {
  event.stopPropagation();
  if (!event.repeat) {
    isEnterFromButton = event.target.tagName === 'BUTTON';
  } else if (isEnterFromButton) {
    event.preventDefault();
  }
};

const FOCUS_ON = {
  input: () => {
    const input = textInput();
    input?.focus();
    input?.setSelectionRange(input.value.length, input.value.length);
  },
  edit: () => editButton.value?.$el.focus(),
  form: () => root.value.querySelector('input')?.focus(),
};

// Otherwise the focus moves only when it was in the card, so a card that
// arrives never takes it from the reply box.
watch(
  [shown, () => suggestion.value?.id],
  async ([name, id], [, previousId]) => {
    if (id !== previousId || name === 'none') {
      isExpanded.value = false;
      showsWhy.value = false;
    }
    const target = focusNext;
    focusNext = '';
    const hadFocus = root.value?.contains(document.activeElement);
    await nextTick();
    if (!root.value) return;
    // Something else starts at its top, where an order card says what the
    // customer wrote after the yes. Not under the hands of a person who types.
    if (body.value && !['edit', 'form'].includes(name)) {
      body.value.scrollTop = 0;
    }
    if (target) {
      FOCUS_ON[target]();
    } else if (hadFocus && !root.value.contains(document.activeElement)) {
      root.value.focus({ preventScroll: true });
    }
  }
);

const hideTold = async which => {
  hideNotice(which);
  const hadFocus = root.value.contains(document.activeElement);
  await nextTick();
  if (hadFocus && !root.value?.contains(document.activeElement)) {
    root.value?.focus({ preventScroll: true });
  }
};

// "Shorten it" is about the answer, which a small screen may have scrolled away.
const saveNoteOrFix = async () => {
  const asked = question.value;
  await saveNote();
  if (asked.error !== 'TOO_LONG' || question.value !== asked) return;
  await nextTick();
  if (!body.value) return;
  const { activeElement } = document;
  const isElsewhere =
    activeElement !== document.body && !root.value.contains(activeElement);
  if (!isElsewhere) FOCUS_ON.input();
  body.value.scrollTop = body.value.scrollHeight;
};

const announcement = ref('');
watch(session, () => {
  announcement.value = '';
});
const announce = async text => {
  announcement.value = '';
  await nextTick();
  announcement.value = text;
};

// The customer's newest words stand at the end of the line about the yes. An
// order goes with one press only if that end was in view for this suggestion and
// this text. Otherwise the first press goes there and reads the line out, for
// people who cannot see it, and the second one sends.
const yesKey = computed(() => `${drawn.value?.id}:${saidYes.value}`);
const endOfYes = ref(null);
const endSeenOf = ref(null);
const endObserver = new IntersectionObserver(
  entries => {
    const { target, intersectionRatio } = entries.at(-1);
    if (target === endOfYes.value && intersectionRatio > 0.9) {
      endSeenOf.value = yesKey.value;
    }
  },
  { threshold: [0, 0.91, 1] }
);
watch(
  endOfYes,
  element => {
    endObserver.disconnect();
    if (element) endObserver.observe(element);
  },
  { flush: 'post' }
);
onBeforeUnmount(() => endObserver.disconnect());
const sendWhenRead = () => {
  if (isSettling.value || !canSend.value) return;
  if (!saidYes.value || endSeenOf.value === yesKey.value) {
    send();
    return;
  }
  endSeenOf.value = yesKey.value;
  // From the top, so that as much of the line as fits stands above its end.
  body.value.scrollTop = 0;
  endOfYes.value.scrollIntoView({ block: 'nearest' });
  hold();
  announce(saidYes.value);
};

const isLineAlone = computed(
  () => shown.value === 'notice' && isAlwaysTold(notice.value)
);

// One short sentence when something is new or decided. "Writing" is not said:
// it follows every message of the customer.
const news = computed(() => {
  if (shown.value === 'edit' && editText.value) return editText.value;
  if (isSending.value && ['card', 'edit'].includes(shown.value)) {
    return t('COMVOR_SUGGESTION.SENDING');
  }
  if (shown.value === 'card') return t('COMVOR_SUGGESTION.READY');
  if (shown.value === 'notice') {
    if (isLineAlone.value) return '';
    return [notice.value.title, noticeText.value].filter(Boolean).join(' ');
  }
  if (noteError.value) return noteError.value;
  if (
    ['placing', 'failed', 'unsure', 'reason', 'offer', 'saved'].includes(
      shown.value
    )
  ) {
    return line.value.more || line.value.text;
  }
  return '';
});
// Each line is said once, also when it stood alone before something came below it.
const told = computed(() => [
  ...toldAbove.value.map(textOf),
  ...(isLineAlone.value ? [noticeText.value] : []),
]);
let said = [];
watch(session, () => {
  said = [];
});
watch(
  [news, () => shown.value === 'card' && suggestion.value?.id, told],
  ([text, id, texts], [previousText, previousId] = []) => {
    const fresh = texts.filter(item => !said.includes(item));
    said.push(...fresh);
    const isSame = text === previousText && id === previousId;
    if (fresh.length || !isSame) {
      const all = [...fresh, !isSame && text].filter(Boolean).join(' ');
      if (all) announce(all);
    }
  },
  { immediate: true }
);
watch(sentCount, () => {
  if (!news.value) announce(t('COMVOR_SUGGESTION.SENT'));
});

const measure = () => {
  const element = body.value;
  if (!element) return;
  const below = element.scrollHeight - element.clientHeight - element.scrollTop;
  hasMoreBelow.value = below > 4;
  isScrollable.value = element.scrollHeight > element.clientHeight + 1;
  // Without the room that the total itself takes, or it would come and go.
  const room = element.clientHeight + (total.value?.offsetHeight || 0);
  showsTotal.value = hasOrder.value && element.scrollHeight > room + 1;
  if (!isExpanded.value) {
    canExpand.value = [...element.querySelectorAll('[data-clamp]')].some(
      text => text.scrollHeight > text.clientHeight + 2
    );
  }
};
useResizeObserver(body, measure);
watch([shown, suggestion, edit, isExpanded], () => nextTick(measure));

// In a low window the card and the reply box scroll together when they do not
// fit, and only then: what scrolls cuts off all that stands out of it, as the
// emoji menu and "Mary is typing" do.
const isTall = ref(false);
// The element around the card and the reply box (MessagesView).
const wrapper = () => root.value?.parentElement;
const fit = () => {
  const replyBox = wrapper()?.lastElementChild;
  const pane = wrapper()?.parentElement;
  if (!replyBox || !pane) return;
  const height =
    replyBox.getBoundingClientRect().bottom -
    root.value.getBoundingClientRect().top;
  // What does not scroll may be as high as the class in MessagesView lets it:
  // max(100% - 4rem, 25rem). The message list always keeps 1rem.
  const room = Math.max(pane.clientHeight - 64, 400);
  // Scrolling squeezes the banner a little. It ends only when there is room to
  // spare, or it would come and go while the window is resized.
  const spare = isTall.value ? 16 : 0;
  // The AI menu is higher than one line. Over a taller card it is not cut off.
  const isMenuCut =
    isEmojiMenuOpen.value ||
    (!!line.value && !!wrapper().querySelector('.n-dropdown-body'));
  isTall.value =
    (isLowWindow.value || isSqueezed.value) &&
    !isMenuCut &&
    height + spare > Math.min(pane.clientHeight - 16, room);
};
useResizeObserver(
  () => [root.value, wrapper()?.lastElementChild, wrapper()?.parentElement],
  fit
);
watch([shown, isLowWindow, isSqueezed], fit, { flush: 'post' });
// The menus, and the banner above the reply box, come and go.
const observer = new MutationObserver(() => {
  isEmojiMenuOpen.value = !!wrapper()?.querySelector('.emoji-dialog');
  fit();
});
onMounted(() => {
  observer.observe(wrapper(), { childList: true, subtree: true });
  fit();
});
onBeforeUnmount(() => observer.disconnect());

// Chatwoot's own words about it are cut off then.
const typingText = computed(() => {
  const users = getTypingUsers.value(currentChat.value.id);
  return isTall.value && users.length ? t(...getTypingUsersText(users)) : '';
});

// The pane is narrow on a phone, and beside an open side panel. This is measured
// here because a CSS container query on this element leaves the card at its old
// height in Chrome when a line is added.
const width = ref(null);

// The card takes its room from the message list. Someone who was reading the
// last message keeps seeing it, and so does everyone when it just arrived.
let cardHeight = 0;
let messageAt = 0;
const messagePanel = () =>
  root.value
    ?.closest('.conversation-details-wrap')
    ?.querySelector('.conversation-panel');
watch([conversationId, () => lastMessage.value?.id], ([id], [previousId]) => {
  if (id !== previousId) return;
  messageAt = Date.now();
  // Chatwoot scrolls to a new message as if there were no card, so a tall card
  // would leave it out of view.
  requestAnimationFrame(() => {
    const panel = messagePanel();
    if (panel && isShown.value) panel.scrollTop = panel.scrollHeight;
  });
});
useResizeObserver(root, () => {
  const { offsetWidth = 0 } = root.value || {};
  width.value =
    (offsetWidth >= 576 && 'columns') || (offsetWidth >= 496 && 'yes') || null;
  const height = root.value?.offsetHeight || 0;
  const grown = height - cardHeight;
  cardHeight = height;
  const panel = messagePanel();
  if (!panel || grown <= 0) return;

  const below = panel.scrollHeight - panel.clientHeight - panel.scrollTop;
  // Chatwoot's own scroll for a new message stops a little above the end.
  if (below <= grown + 48 || Date.now() - messageAt < 1000)
    panel.scrollTop = panel.scrollHeight;
});

const FOCUS =
  'focus-visible:!outline-2 focus-visible:!outline-n-brand focus-visible:outline-offset-2';
const PRESS = `!h-11 !font-semibold aria-disabled:cursor-not-allowed aria-disabled:opacity-50 aria-disabled:!brightness-100 aria-disabled:!scale-100 ${FOCUS}`;
// A touch screen keeps the hover colour on the spot that was tapped last, also
// when another button takes that place: it would look picked. Button draws the
// colour, so it is taken back here for screens that cannot hover.
const NO_HOVER = {
  solid: '[@media(hover:none)]:[&:hover:not(:focus-visible)]:!brightness-100',
  outline: '[@media(hover:none)]:[&:hover:not(:focus-visible)]:!bg-transparent',
  ghost: '[@media(hover:none)]:[&:hover:not(:focus-visible)]:!bg-transparent',
  faded: '[@media(hover:none)]:[&:hover:not(:focus-visible)]:!bg-n-brand/10',
  link: '[@media(hover:none)]:[&:hover:not(:focus-visible)]:!no-underline',
};
const MAIN = `${PRESS} ${NO_HOVER.solid} grow group-data-[wide]/suggestion:grow-0 group-data-[wide]/suggestion:min-w-24`;
</script>

<template>
  <div
    ref="root"
    tabindex="-1"
    :role="isShown ? 'region' : null"
    :aria-label="isShown ? t('COMVOR_SUGGESTION.TITLE') : null"
    :data-wide="width"
    class="group/suggestion relative flex min-h-0 flex-col !outline-none [@media(max-height:560px)]:shrink-0"
    :class="{ 'shrink-0': isSqueezed }"
    @keydown.enter="onEnter"
  >
    <div class="sr-only" aria-live="polite" data-testid="suggestion-news">
      {{ announcement }}
    </div>

    <!-- What became of an earlier press, with its own Dismiss -->
    <div
      v-for="kept in toldAbove"
      :key="kept.suggestion_id"
      class="mx-2 mb-2 flex min-h-14 shrink-0 flex-wrap items-center gap-x-2.5 gap-y-1 rounded-xl border border-solid border-n-iris-6 bg-n-iris-2 py-1.5 pe-2 ps-3 text-sm leading-normal text-n-slate-12"
      data-testid="suggestion-told"
    >
      <Icon
        icon="i-ph-sparkle-fill"
        class="size-4 shrink-0 text-n-iris-9"
        aria-hidden="true"
      />
      <div
        :id="`comvor-suggestion-told-${kept.suggestion_id}`"
        class="min-w-0 flex-1 basis-48 py-1.5 [overflow-wrap:anywhere]"
        dir="auto"
      >
        {{ textOf(kept) }}
      </div>
      <Button
        type="button"
        variant="ghost"
        color="slate"
        :label="t('COMVOR_SUGGESTION.DISMISS')"
        :aria-describedby="`comvor-suggestion-told-${kept.suggestion_id}`"
        :class="[PRESS, NO_HOVER.ghost]"
        class="ms-auto !px-3 !text-n-slate-12"
        @click="hideTold(kept)"
      />
    </div>

    <div
      v-if="isShown"
      class="mx-2 mb-2 flex min-h-0 flex-col rounded-xl border border-solid border-n-iris-6 bg-n-iris-2 text-sm leading-normal text-n-slate-12"
      :class="heightClass"
      :data-view="shown"
      :data-comvor-tall="isTall ? '' : null"
      :data-comvor-suggestion="isOrderInView ? 'order' : 'message'"
    >
      <!-- One line: a state, with its buttons -->
      <template v-if="line">
        <div
          class="flex min-h-14 flex-wrap items-center gap-x-2.5 gap-y-1 py-1.5 pe-2 ps-3"
        >
          <Spinner
            v-if="line.isBusy"
            :size="16"
            class="shrink-0 text-n-brand"
            aria-hidden="true"
          />
          <Icon
            v-else
            icon="i-ph-sparkle-fill"
            class="size-4 shrink-0 text-n-iris-9"
            aria-hidden="true"
          />
          <div class="min-w-0 flex-1 basis-48 py-1.5">
            <div dir="auto">
              <strong v-if="line.title" class="font-semibold">
                {{ line.title }}
              </strong>
              {{ line.text }}
            </div>
            <div v-if="line.more" dir="auto" data-testid="suggestion-more">
              {{ line.more }}
            </div>
          </div>
          <div v-if="line.buttons?.length" class="ms-auto flex gap-1">
            <Button
              v-for="button in line.buttons"
              :key="button.label"
              type="button"
              :variant="button.variant || 'outline'"
              :color="button.variant === 'solid' ? 'blue' : 'slate'"
              :label="button.label"
              :class="[
                PRESS,
                NO_HOVER[button.variant || 'outline'],
                button.variant !== 'solid' && '!text-n-slate-12',
              ]"
              class="!px-3"
              @click="button.run()"
            />
          </div>
        </div>
        <div
          v-if="shown === 'reason'"
          class="flex flex-wrap gap-2 px-3 pb-3"
          role="group"
          :aria-label="line.text"
        >
          <Button
            v-for="reason in reasons"
            :key="reason.value"
            type="button"
            :variant="question.reason === reason.value ? 'faded' : 'outline'"
            :color="question.reason === reason.value ? 'blue' : 'slate'"
            :label="reason.label"
            :aria-pressed="question.reason === reason.value"
            :aria-disabled="!!question.reason"
            :class="[
              PRESS,
              question.reason === reason.value
                ? `${NO_HOVER.faded} !opacity-100`
                : `${NO_HOVER.outline} !text-n-slate-12`,
            ]"
            class="!rounded-full !font-medium"
            @click="pickReason(reason.value)"
          />
        </div>
      </template>

      <template v-else>
        <div class="flex h-10 shrink-0 items-center gap-2 ps-3">
          <Icon
            icon="i-ph-sparkle-fill"
            class="size-4 shrink-0 text-n-iris-9"
            aria-hidden="true"
          />
          <span class="flex-1 text-xs font-semibold text-n-iris-11">
            {{
              shown === 'form'
                ? t('COMVOR_SUGGESTION.NOTE.HEADING')
                : t('COMVOR_SUGGESTION.TITLE')
            }}
          </span>
          <span
            v-if="typingText"
            class="min-w-0 truncate pe-3 text-xs text-n-slate-11"
            aria-hidden="true"
            data-testid="suggestion-typing"
          >
            {{ typingText }}
          </span>
          <Button
            v-if="basedOn"
            type="button"
            variant="ghost"
            color="slate"
            icon="i-lucide-info"
            :title="t('COMVOR_SUGGESTION.WHY')"
            :aria-label="t('COMVOR_SUGGESTION.WHY')"
            :aria-expanded="showsWhy"
            class="!size-11 !text-n-slate-11 aria-expanded:!text-n-iris-11"
            :class="[FOCUS, NO_HOVER.ghost]"
            @click="showsWhy = !showsWhy"
          />
        </div>

        <!-- In a very low window the text stays in view: nobody should press
             Send for something they cannot see -->
        <div
          class="relative flex [@media(max-height:560px)]:min-h-20 flex-col"
          :class="isSqueezed ? 'min-h-20' : 'min-h-0'"
        >
          <div
            ref="body"
            class="flex min-h-0 flex-col gap-1.5 overflow-y-auto [&>*]:shrink-0 px-3 pb-1 -outline-offset-2 focus-visible:outline-n-brand"
            :tabindex="isScrollable ? 0 : null"
            :role="isScrollable ? 'group' : null"
            :aria-label="isScrollable ? t('COMVOR_SUGGESTION.SCROLLS') : null"
            @scroll.passive="measure"
          >
            <!-- The note a person saves from their own answer -->
            <template v-if="shown === 'form'">
              <div class="text-xs text-n-slate-11">
                {{ t('COMVOR_SUGGESTION.NOTE.HINT') }}
              </div>
              <label class="!text-xs !font-semibold !leading-normal">
                {{ t('COMVOR_SUGGESTION.NOTE.TITLE') }}
                <input
                  v-model="question.note.title"
                  type="text"
                  dir="auto"
                  class="!mb-0 mt-1 !h-11 !bg-n-solid-1 !text-base"
                  :readonly="question.isSaving"
                />
              </label>
              <label class="!text-xs !font-semibold !leading-normal">
                {{ t('COMVOR_SUGGESTION.NOTE.ANSWER') }}
                <textarea
                  v-model="question.note.content"
                  dir="auto"
                  rows="2"
                  class="!mb-0 mt-1 max-h-40 min-h-16 resize-none !bg-n-solid-1 !text-base"
                  :aria-describedby="noteError ? 'comvor-note-error' : null"
                  :readonly="question.isSaving"
                />
              </label>
            </template>

            <template v-else>
              <div
                v-if="basedOn && showsWhy"
                dir="auto"
                class="text-xs text-n-slate-11 [overflow-wrap:anywhere]"
              >
                {{
                  t('COMVOR_SUGGESTION.BASED_ON', {
                    sources: basedOn,
                  })
                }}
              </div>
              <div
                v-if="isBoxNotice && shown !== 'edit'"
                dir="auto"
                class="rounded-lg bg-n-amber-3 px-2.5 py-2 text-n-amber-12 [overflow-wrap:anywhere]"
                data-testid="suggestion-warning"
              >
                <strong v-if="notice.title" class="font-semibold">
                  {{ notice.title }}
                </strong>
                {{ noticeText }}
              </div>

              <template v-if="shown === 'card' || shown === 'edit'">
                <!-- In full: with what the customer wrote after the yes, the
                     person decides whether to place the order -->
                <div
                  v-if="isOrder"
                  :key="yesKey"
                  dir="auto"
                  class="relative [overflow-wrap:anywhere]"
                  data-testid="suggestion-said-yes"
                >
                  {{ saidYes || t('COMVOR_SUGGESTION.ORDER.SAID_YES') }}
                  <!-- The last line, and a little below it: the shadow at the
                       edge does not cover the words then -->
                  <span
                    ref="endOfYes"
                    class="pointer-events-none absolute inset-x-0 -bottom-2 h-7"
                  />
                </div>
                <div
                  class="grid grid-cols-1 gap-2"
                  :class="{
                    'group-data-[wide=columns]/suggestion:grid-cols-2 group-data-[wide=columns]/suggestion:gap-4':
                      isOrder,
                  }"
                >
                  <ComvorSuggestionOrder
                    v-if="isOrder"
                    :key="drawn.id"
                    :order="drawn.order"
                  />
                  <div class="grid min-w-0 auto-rows-max grid-cols-1 gap-2">
                    <div
                      v-if="isOrder"
                      class="text-xs text-n-slate-11"
                      :class="{ '-mb-2': shown === 'card' }"
                    >
                      {{ t('COMVOR_SUGGESTION.ORDER.THEN_GETS') }}
                    </div>
                    <template v-for="part in parts" :key="part.key">
                      <ComvorSuggestionOrder
                        v-if="part.order_box"
                        :order="drawn.order"
                      />
                      <textarea
                        v-else-if="part.isInput"
                        v-model="edit.text"
                        dir="auto"
                        rows="2"
                        :readonly="isSending"
                        :aria-label="t('COMVOR_SUGGESTION.YOUR_REPLY')"
                        :placeholder="
                          hasOrder ? t('COMVOR_SUGGESTION.ONLY_ORDER') : null
                        "
                        class="!mb-0 mt-0.5 max-h-40 min-h-16 resize-none !bg-n-solid-1 !text-base"
                        data-testid="suggestion-input"
                      />
                      <div
                        v-else-if="part.type === 'text'"
                        dir="auto"
                        class="[overflow-wrap:anywhere]"
                        :class="{
                          'line-clamp-3 group-data-[wide]/suggestion:line-clamp-6':
                            !hasOrder && !isExpanded,
                        }"
                        :data-clamp="hasOrder ? null : ''"
                        data-testid="suggestion-text"
                      >
                        <template
                          v-for="(piece, at) in piecesOf(part)"
                          :key="at"
                        >
                          <strong v-if="piece.isBold" :class="piece.look">{{
                            piece.text
                          }}</strong>
                          <span v-else :class="piece.look">{{
                            piece.text
                          }}</span>
                        </template>
                      </div>
                      <div
                        v-else-if="part.type === 'photo'"
                        class="grid grid-cols-1 gap-1"
                      >
                        <div
                          class="flex items-center gap-2.5 text-xs text-n-slate-11"
                        >
                          <img
                            :src="part.url"
                            :alt="part.label || ''"
                            class="h-11 w-16 shrink-0 rounded-md bg-n-slate-4 object-cover text-[0]"
                          />
                          <span dir="auto" class="min-w-0">
                            {{
                              t('COMVOR_SUGGESTION.PHOTO', {
                                name: part.label || '',
                              })
                            }}
                          </span>
                        </div>
                        <div
                          v-if="part.caption"
                          dir="auto"
                          class="[overflow-wrap:anywhere]"
                        >
                          <template
                            v-for="(piece, at) in piecesOf({
                              text: part.caption,
                              locked: false,
                            })"
                            :key="at"
                          >
                            <strong v-if="piece.isBold" :class="piece.look">{{
                              piece.text
                            }}</strong>
                            <span v-else :class="piece.look">{{
                              piece.text
                            }}</span>
                          </template>
                        </div>
                      </div>
                      <div
                        v-else
                        class="flex flex-wrap items-center gap-1.5 text-xs text-n-slate-11"
                      >
                        {{ t('COMVOR_SUGGESTION.CAN_TAP') }}
                        <span
                          v-for="(option, at) in part.options"
                          :key="at"
                          dir="auto"
                          class="rounded-md border border-dashed border-n-iris-8 px-2 py-0.5 text-n-slate-12"
                        >
                          {{ option }}
                        </span>
                      </div>
                    </template>
                    <Button
                      v-if="shown === 'card' && !hasOrder && canExpand"
                      type="button"
                      variant="link"
                      color="blue"
                      :label="
                        isExpanded
                          ? t('COMVOR_SUGGESTION.SHOW_LESS')
                          : t('COMVOR_SUGGESTION.SHOW_ALL')
                      "
                      :aria-expanded="isExpanded"
                      class="relative -mt-1 mb-1 justify-self-start !font-semibold after:absolute after:-inset-x-1 after:-inset-y-3 after:content-['']"
                      :class="[FOCUS, NO_HOVER.link]"
                      @click="isExpanded = !isExpanded"
                    />
                  </div>
                </div>
              </template>
            </template>
          </div>
          <div
            v-if="hasMoreBelow"
            class="pointer-events-none absolute inset-x-0 bottom-0 h-4 bg-gradient-to-t from-n-iris-6 to-transparent"
          />
        </div>

        <div
          v-if="shown === 'form' && noteError"
          id="comvor-note-error"
          class="shrink-0 px-3 pt-1.5 text-n-ruby-11"
        >
          {{ noteError }}
        </div>
        <!-- What the press will do, never scrolled away: nobody should approve
             what they did not see. An edit changes nothing here for an order -->
        <div
          v-if="shown === 'card' || isOrderInView"
          class="shrink-0 px-3 font-semibold"
          :class="{ 'pt-1.5': showsTotal || pickedActions.length }"
        >
          <div
            v-if="showsTotal"
            ref="total"
            class="text-end tabular-nums"
            data-testid="suggestion-total"
          >
            {{ totalText }}
          </div>
          <div
            v-for="action in pickedActions"
            :key="action.kind"
            data-testid="suggestion-action"
          >
            {{ action.line }}
          </div>
        </div>
        <div
          v-else-if="shown === 'edit' && isEditLive && edit.actions.length"
          class="shrink-0 px-3"
          data-testid="suggestion-actions"
        >
          <label
            v-for="action in edit.actions"
            :key="action.kind"
            class="flex min-h-11 cursor-pointer items-start gap-2.5 pt-2 !leading-normal"
          >
            <Checkbox
              v-model="action.picked"
              :disabled="isSending"
              class="mt-0.5 shrink-0 [&>input:checked]:!bg-n-brand [&>input:not(:checked)]:!bg-transparent"
            />
            <span class="min-w-0">
              {{ action.edit_label }}
              <span
                v-if="action.picked && action.sentence"
                dir="auto"
                class="block text-xs font-normal text-n-slate-11 [overflow-wrap:anywhere]"
              >
                {{ t('COMVOR_SUGGESTION.ADDS', { sentence: action.sentence }) }}
              </span>
            </span>
          </label>
        </div>
        <!-- Exactly one of these rows shows, and at most one Send -->
        <div
          v-if="shown === 'edit' && editText"
          class="flex shrink-0 flex-wrap items-center gap-x-2.5 gap-y-1 py-1.5 pe-2 ps-3"
        >
          <div class="min-w-0 flex-1 basis-48 py-1.5" dir="auto">
            {{ editText }}
          </div>
          <div class="ms-auto flex flex-wrap justify-end gap-2">
            <Button
              v-for="button in editButtons"
              :key="button.label"
              type="button"
              :variant="button.variant || 'outline'"
              :color="button.variant ? 'blue' : 'slate'"
              :label="button.label"
              :class="[
                PRESS,
                NO_HOVER[button.variant || 'outline'],
                !button.variant && '!text-n-slate-12',
              ]"
              @click="button.run()"
            />
          </div>
        </div>
        <div
          v-else
          class="flex shrink-0 flex-wrap justify-end gap-2 px-2.5 pb-2.5 pt-2"
        >
          <template v-if="shown === 'form'">
            <Button
              type="button"
              variant="ghost"
              color="slate"
              :label="t('COMVOR_SUGGESTION.CANCEL')"
              :class="[PRESS, NO_HOVER.ghost]"
              @click="closeQuestion"
            />
            <Button
              type="button"
              variant="solid"
              color="blue"
              :label="t('COMVOR_SUGGESTION.NOTE.SAVE')"
              :aria-disabled="!canSaveNote"
              :class="MAIN"
              @click="saveNoteOrFix"
            />
          </template>
          <Button
            v-else-if="shown === 'notice'"
            type="button"
            variant="ghost"
            color="slate"
            :label="t('COMVOR_SUGGESTION.DISMISS')"
            :class="[PRESS, NO_HOVER.ghost]"
            @click="hideNotice()"
          />
          <template v-else>
            <Button
              v-if="shown === 'edit'"
              type="button"
              variant="ghost"
              color="slate"
              :label="t('COMVOR_SUGGESTION.CANCEL')"
              :aria-disabled="isSending"
              :class="[PRESS, NO_HOVER.ghost]"
              @click="press(closeEdit, 'edit')"
            />
            <Button
              v-else
              type="button"
              variant="ghost"
              color="slate"
              :label="t('COMVOR_SUGGESTION.DISMISS')"
              :aria-disabled="isSending || isNewCard || !!session.busy"
              :class="[PRESS, NO_HOVER.ghost]"
              @click="dismiss"
            />
            <Button
              v-if="shown === 'card' && canEdit"
              ref="editButton"
              type="button"
              variant="outline"
              color="slate"
              :label="t('COMVOR_SUGGESTION.EDIT')"
              :aria-disabled="isSending || !!session.busy"
              :class="[PRESS, NO_HOVER.outline]"
              class="!text-n-slate-12"
              @click="press(startEdit, 'input')"
            />
            <Button
              v-if="suggestion.can_reply"
              type="button"
              variant="solid"
              color="blue"
              :label="
                isSending
                  ? t('COMVOR_SUGGESTION.SENDING')
                  : suggestion.main_button
              "
              :aria-disabled="!canSend || isNewCard"
              :class="MAIN"
              data-testid="suggestion-send"
              @click="sendWhenRead"
            />
          </template>
        </div>
      </template>
    </div>
  </div>
</template>
