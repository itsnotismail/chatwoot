# frozen_string_literal: true

# A portal-provisioned owner is a provider 'email' user of an SSO-configured
# account: they reach Chatwoot through the platform sso_auth_token hand-off,
# so no SSO sign-in ever converted them, and their Chatwoot password is
# random. Their portal password must still sign them in to the app, and the
# first portal-verified sign-in converts them as an SSO sign-in would.
require 'rails_helper'

RSpec.describe DeviseOverrides::SessionsController, type: :controller do
  include Devise::Test::ControllerHelpers

  let(:portal_env) do
    { COMVOR_PORTAL_API_URL: 'https://api.comvor.test', PORTAL_FORK_SHARED_SECRET: 'shhh' }
  end
  let(:verify_url) { 'https://api.comvor.test/portal/api/v1/internal/fork/verify-password' }
  let(:account) { create(:account) }
  let(:chatwoot_password) { 'ChatwootSideOnly1!' }
  let(:portal_password) { 'PortalSide1!' }
  let!(:owner) { create(:user, provider: 'email', password: chatwoot_password, account: account, role: :administrator) }

  before do
    request.env['devise.mapping'] = Devise.mappings[:user]
  end

  def sso_on(for_account)
    for_account.enable_features!('saml')
    Comvor::SamlSetting.new(account: for_account).save!(validate: false)
  end

  def stub_verify(body)
    stub_request(:post, verify_url).to_return(status: 200, body: body.to_json)
  end

  def sign_in_as(email: owner.email, password: portal_password)
    with_modified_env(portal_env) { post :create, params: { email: email, password: password } }
  end

  def refusal
    { status: response.status, body: response.parsed_body }
  end

  def unknown_email_refusal
    sign_in_as(email: 'nobody@example.test')
    refusal
  end

  context 'when the account has SSO configured' do
    before { sso_on(account) }

    it 'signs the owner in with the portal password and converts them to saml' do
      stub_verify({ ok: true, totp_required: false })

      expect { sign_in_as }.to change { owner.reload.tokens.count }.by(1)

      expect(response).to have_http_status(:success)
      expect(owner.reload.provider).to eq('saml')
      expect(a_request(:post, verify_url)).to have_been_made.once
    end

    it 'converts before the portal second factor, so the challenge can be answered' do
      stub_verify({ ok: true, totp_required: true })

      sign_in_as

      expect(response).to have_http_status(:partial_content)
      expect(response.parsed_body['mfa_required']).to be(true)
      expect(owner.reload.provider).to eq('saml')
    end

    it 'refuses a password the portal rejects exactly like an unknown email, and converts nobody' do
      stub_verify({ ok: false, totp_required: false })

      sign_in_as
      rejected = refusal

      expect(rejected).to eq(unknown_email_refusal)
      expect(owner.reload.provider).to eq('email')
    end

    it 'signs in with the Chatwoot password as upstream does, without asking the portal' do
      sign_in_as(password: chatwoot_password)

      expect(response).to have_http_status(:success)
      expect(owner.reload.provider).to eq('email')
      expect(a_request(:post, verify_url)).not_to have_been_made
    end

    it 'never asks the portal about an empty password' do
      sign_in_as(password: '')

      expect(a_request(:post, verify_url)).not_to have_been_made
      expect(owner.reload.provider).to eq('email')
    end

    it 'converts for good: the Chatwoot password alone no longer signs in' do
      stub_request(:post, verify_url).to_return(
        { status: 200, body: { ok: true, totp_required: false }.to_json },
        { status: 200, body: { ok: false, totp_required: false }.to_json }
      )
      sign_in_as

      sign_in_as(password: chatwoot_password)

      expect(response).to have_http_status(:unauthorized)
      expect(a_request(:post, verify_url)).to have_been_made.twice
    end

    it 'finds the owner whatever the case and padding of the email' do
      stub_verify({ ok: true, totp_required: false })

      sign_in_as(email: "  #{owner.email.upcase} ")

      expect(response).to have_http_status(:success)
      expect(owner.reload.provider).to eq('saml')
    end

    it 'converts nobody the portal cannot be reached for, and answers as for an unknown email' do
      stub_request(:post, verify_url).to_timeout

      sign_in_as
      unreachable = refusal

      expect(unreachable).to eq(unknown_email_refusal)
      expect(owner.reload.provider).to eq('email')
    end

    it 'does not convert an inactive owner' do
      stub_verify({ ok: true, totp_required: false })
      owner.update!(confirmed_at: nil)

      sign_in_as

      expect(response).to have_http_status(:unauthorized)
      expect(owner.reload.provider).to eq('email')
    end

    it 'converts a member of one SSO account and one other account' do
      stub_verify({ ok: true, totp_required: false })
      create(:account_user, user: owner, account: create(:account))

      sign_in_as

      expect(response).to have_http_status(:success)
      expect(owner.reload.provider).to eq('saml')
    end

    it 'answers a blank password as for an unknown email' do
      sign_in_as(password: '')
      blank = refusal

      expect(blank).to eq(unknown_email_refusal)
    end

    it 'leaves a user of another provider to upstream' do
      owner.update!(provider: 'google')

      sign_in_as

      expect(a_request(:post, verify_url)).not_to have_been_made
      expect(response).to have_http_status(:unauthorized)
    end
  end

  it 'does not ask the portal for an email user with no SSO-configured account' do
    sign_in_as

    expect(a_request(:post, verify_url)).not_to have_been_made
    expect(response).to have_http_status(:unauthorized)
    expect(owner.reload.provider).to eq('email')
  end

  it 'does not count settings without the saml feature as SSO configured' do
    Comvor::SamlSetting.new(account: account).save!(validate: false)

    sign_in_as

    expect(a_request(:post, verify_url)).not_to have_been_made
  end

  it 'does not ask the portal when delegation is off' do
    sso_on(account)

    post :create, params: { email: owner.email, password: portal_password }

    expect(a_request(:post, verify_url)).not_to have_been_made
    expect(owner.reload.provider).to eq('email')
  end
end
