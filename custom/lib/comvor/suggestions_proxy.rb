# frozen_string_literal: true

# The dashboard suggestion card's calls, passed on to comvor-api's fork-facing
# suggestion routes with the shared secret and who is signed in
# (Comvor::ReplySuggestionsController). Set up and trusted as
# Comvor::PortalFork is, which carries only POSTs whose failures are all alike;
# here the status and body are the card's, so they are handed back.
#
# One attempt only: a send must never be repeated on its own. Nothing sent or
# received is logged.
module Comvor::SuggestionsProxy
  OPEN_TIMEOUT = 3
  READ_TIMEOUT = 5
  # The statuses that answer with no body at all.
  BODILESS = [201, 204].freeze

  # body is nil for a bodiless answer, else the api's JSON, unchanged.
  # retry_after is how many seconds a 429 asks to wait, or nil.
  Answer = Struct.new(:status, :body, :retry_after)

  module_function

  # The api's answer, or nil when there is none fit to pass on: the api could
  # not be reached in time, redirected, sent something that is not JSON, or did
  # not accept our secret (its 401 is about this server, not the signed-in user).
  # verb is a Net::HTTPRequest class, path is under /api/v1/internal/fork, and
  # headers say who is asking.
  def call(verb, path, headers:, body: nil)
    uri = URI.parse("#{Comvor::PortalIdp.base_url}/api/v1/internal/fork/#{path}")
    request = build(verb, uri, headers, body)
    answer(request, perform(uri, request))
  rescue SocketError, SystemCallError, Timeout::Error, IOError, Net::ProtocolError, Net::HTTPBadResponse, Net::HTTPHeaderSyntaxError,
         URI::InvalidURIError, OpenSSL::SSL::SSLError, Zlib::Error => e
    warn_failure(verb::METHOD, path, e.class.name)
  end

  def build(verb, uri, headers, body)
    request = verb.new(uri.request_uri, headers.merge('X-Comvor-Portal-Secret' => Comvor::PortalFork.secret))
    return request unless body

    request['Content-Type'] = 'application/json'
    request.body = body.to_json
    request
  end

  # Net::HTTP's timeouts are for each read and write, so an answer that
  # trickles in would never end: the whole exchange has a deadline too.
  def perform(uri, request)
    Timeout.timeout(OPEN_TIMEOUT + READ_TIMEOUT) do
      Net::HTTP.start(uri.host, uri.port, use_ssl: uri.scheme == 'https', open_timeout: OPEN_TIMEOUT, read_timeout: READ_TIMEOUT,
                                          write_timeout: READ_TIMEOUT, max_retries: 0) do |http|
        http.request(request)
      end
    end
  end

  def answer(request, response)
    status = response.code.to_i
    return warn_failure(request.method, request.path, 'status 401, is the shared secret the same on both sides?') if status == 401

    body = response.body.to_s.dup.force_encoding(Encoding::UTF_8)
    return Answer.new(status, nil) if body.empty? && BODILESS.include?(status)
    return Answer.new(status, body, retry_after(response)) if [2, 4, 5].include?(status / 100) && json?(body)

    warn_failure(request.method, request.path, "status #{status} without a JSON answer")
  end

  def retry_after(response)
    response['Retry-After'].to_s[/\A\d{1,6}\z/] if response.code == '429'
  end

  def json?(body)
    body.valid_encoding? && JSON.parse(body).is_a?(Hash)
  rescue JSON::ParserError
    false
  end

  def warn_failure(method, path, reason)
    Rails.logger.warn("Comvor suggestions #{method} #{path} failed: #{reason}")
    nil
  end
end
