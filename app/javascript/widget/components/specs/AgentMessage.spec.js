import { mount } from '@vue/test-utils';
import { createStore } from 'vuex';
import VueDOMPurifyHTML from 'vue-dompurify-html';
import AgentMessage from '../AgentMessage.vue';

// Comvor puts the id of the person who approved a message of the AI on it, for
// the team. The customer is not told that, nor who it was.
describe('a message that a person approved, in the widget of the customer', () => {
  const show = attributes => {
    window.chatwootWebChannel = {
      websiteName: 'Example Shop',
      enabledFeatures: [],
    };
    return mount(AgentMessage, {
      props: {
        message: {
          id: 1,
          content: 'We deliver on Sunday.',
          message_type: 1,
          content_type: 'text',
          content_attributes: attributes,
          created_at: 1766836800,
          showAvatar: true,
          sender: { id: 1, name: 'Comvor AI', type: 'agent_bot' },
        },
      },
      global: {
        plugins: [
          createStore({
            getters: { 'appConfig/getWidgetColor': () => '#000' },
          }),
          VueDOMPurifyHTML,
        ],
        stubs: { Avatar: true, MessageReplyButton: true },
      },
    });
  };

  it('looks as every other message', () => {
    const approved = show({ approved_by_user_id: 98765 }).html();
    expect(approved).toBe(show({}).html());
    expect(approved).toContain('We deliver on Sunday.');
    expect(approved).toContain('Comvor AI');
    expect(approved).not.toContain('98765');
    expect(approved).not.toMatch(/sent by/i);
  });
});
