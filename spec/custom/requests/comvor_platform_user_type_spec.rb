require 'rails_helper'

# comvor-api's account erasure deletes a tenant's admin user only when the
# Platform API says it is a plain user ("User"), never a SuperAdmin. Upstream
# does not render `type`, and a plain user's STI column is NULL, so the
# override renders "User" for it.
RSpec.describe 'Comvor Platform user type', type: :request do
  let(:platform_app) { create(:platform_app) }
  let(:headers) { { api_access_token: platform_app.access_token.token } }

  it 'renders User for a plain user' do
    user = create(:user)
    create(:platform_app_permissible, platform_app: platform_app, permissible: user)

    get "/platform/api/v1/users/#{user.id}", headers: headers, as: :json

    expect(response).to have_http_status(:success)
    expect(response.parsed_body['type']).to eq('User')
    expect(response.parsed_body['email']).to eq(user.email)
  end

  it 'renders SuperAdmin for a super admin' do
    admin = create(:super_admin)
    create(:platform_app_permissible, platform_app: platform_app, permissible: admin)

    get "/platform/api/v1/users/#{admin.id}", headers: headers, as: :json

    expect(response).to have_http_status(:success)
    expect(response.parsed_body['type']).to eq('SuperAdmin')
  end

  it 'still renders the upstream fields' do
    user = create(:user)
    create(:platform_app_permissible, platform_app: platform_app, permissible: user)

    get "/platform/api/v1/users/#{user.id}", headers: headers, as: :json

    expected = %w[access_token account_id available_name avatar_url confirmed display_name
                  message_signature email id name provider pubsub_token role ui_settings uid accounts]
    expect(response.parsed_body.keys).to include(*expected)
  end
end
