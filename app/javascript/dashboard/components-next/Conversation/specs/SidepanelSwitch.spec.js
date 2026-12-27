import { mount } from '@vue/test-utils';
import { createStore } from 'vuex';
import SidepanelSwitch from '../SidepanelSwitch.vue';

const showSwitch = hasCopilot =>
  mount(SidepanelSwitch, {
    global: {
      plugins: [
        createStore({
          getters: {
            getCurrentAccountId: () => 1,
            getUISettings: () => ({}),
            'accounts/isFeatureEnabledonAccount': () => () => hasCopilot,
          },
        }),
      ],
    },
  });

// jsdom has no layout, so this only holds the classes. The header of a chat is
// 6rem high below xl, and its second row is empty at the end.
describe('SidepanelSwitch', () => {
  it.each([false, true])(
    'stays in the header on a phone, with a second button: %s',
    hasCopilot => {
      const classes = showSwitch(hasCopilot).classes();
      expect(classes).toEqual(
        expect.arrayContaining(['top-11', 'flex-row', 'xl:top-24'])
      );
      expect(classes).toContain('xl:flex-col');
      expect(classes).not.toContain('top-36');
    }
  );
});
