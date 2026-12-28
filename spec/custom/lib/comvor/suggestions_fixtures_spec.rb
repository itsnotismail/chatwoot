# frozen_string_literal: true

# The suggestion card's example answers are a copy of comvor-api's
# (internal/api/testdata/suggestions). They are never edited here: change them
# there and copy the folder again, MANIFEST.sha256 included.
require 'rails_helper'

RSpec.describe 'Comvor suggestion fixtures' do # rubocop:disable RSpec/DescribeClass
  folder = Rails.root.join('spec/fixtures/comvor_suggestions')
  manifest = folder.join('MANIFEST.sha256').read.lines(chomp: true).to_h { |line| line.split.reverse }

  it 'holds exactly the files the manifest lists' do
    expect(folder.children.map { |file| file.basename.to_s } - ['MANIFEST.sha256']).to match_array(manifest.keys)
  end

  manifest.each do |name, digest|
    it "has an unchanged #{name}" do
      expect(Digest::SHA256.file(folder.join(name)).hexdigest).to eq(digest)
    end
  end
end
