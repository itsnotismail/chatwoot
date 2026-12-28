import { mount } from '@vue/test-utils';
import { createStore } from 'vuex';
import VueDOMPurifyHTML from 'vue-dompurify-html';
import MessageList from '../MessageList.vue';

vi.mock('vue-router', () => ({ useRoute: () => ({ query: {} }) }));

const ADAM = 5;
const MARY = 6;
const NOON = 1766836800;

let id = 0;
const sent = (content, approvedBy, changes = {}) => {
  id += 1;
  return {
    id,
    content,
    message_type: 1,
    content_type: 'text',
    content_attributes: approvedBy ? { approved_by_user_id: approvedBy } : {},
    created_at: NOON + id,
    conversation_id: 7,
    inbox_id: 1,
    status: 'sent',
    private: false,
    attachments: [],
    sender: { id: 1, name: 'Comvor AI', type: 'agent_bot' },
    sender_type: 'AgentBot',
    ...changes,
  };
};

const show = (messages, agents = undefined) => {
  const store = createStore({
    getters: {
      getSelectedChat: () => ({ id: 7, inbox_id: 1, messages }),
      getSelectedChatAttachments: () => [],
      getCurrentAccountId: () => 1,
      'globalConfig/get': () => ({}),
      'inboxes/getInbox': () => () => ({}),
      'inboxes/getInboxById': () => () => ({
        channel_type: 'Channel::WebWidget',
      }),
      'accounts/isFeatureEnabledonAccount': () => () => false,
    },
    modules: {
      agents: {
        namespaced: true,
        state: {
          records: agents || [
            { id: ADAM, name: 'Adam' },
            { id: MARY, name: 'Mary' },
          ],
        },
        getters: {
          getAgentById: state => wanted =>
            state.records.find(agent => agent.id === Number(wanted)) || {},
        },
      },
    },
  });
  return mount(MessageList, {
    props: { currentUserId: ADAM, messages },
    global: {
      plugins: [store, VueDOMPurifyHTML],
      stubs: { ContextMenu: true, Avatar: true },
    },
  });
};
const linesOf = list =>
  list.findAll('[data-testid="comvor-approved-by"]').map(line => line.text());

describe('who approved a message of the AI', () => {
  it('stands below the message', () => {
    const list = show([sent('We deliver.', ADAM)]);
    expect(linesOf(list)).toEqual(['Sent by Adam']);
    expect(list.text()).toContain('We deliver.');
  });

  it('is not there for a message without it', () => {
    expect(linesOf(show([sent('We deliver.')]))).toEqual([]);
  });

  it('is found when the id is text', () => {
    expect(linesOf(show([sent('Blue', String(MARY))]))).toEqual([
      'Sent by Mary',
    ]);
  });

  it('takes its direction from the name', () => {
    const list = show([sent('We deliver.', ADAM)]);
    const line = list.find('[data-testid="comvor-approved-by"]');
    expect(line.attributes('dir')).toBe('auto');
  });

  it('is left out for someone who has left', () => {
    const list = show([sent('We deliver.', 99)]);
    expect(linesOf(list)).toEqual([]);
    expect(list.text()).not.toContain('Sent by');
  });

  it('is said once for the messages of one suggestion', () => {
    const list = show([sent('One', ADAM), sent('Two', ADAM)]);
    expect(linesOf(list)).toEqual(['Sent by Adam']);
  });

  it('is not said for the message before, of someone else or of the AI', () => {
    expect(linesOf(show([sent('One', MARY), sent('Two', ADAM)]))).toEqual([
      'Sent by Mary',
      'Sent by Adam',
    ]);
    const list = show([sent('On its own'), sent('Two', ADAM)]);
    expect(linesOf(list)).toEqual(['Sent by Adam']);
    expect(list.findAll('time')).toHaveLength(2);
  });
});
