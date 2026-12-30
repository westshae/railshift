# typed: true
# frozen_string_literal: true

class PostResource < ApplicationResource
  extend T::Sig

  attribute :title, :string
  attribute :body, :string
  attribute :status, :string
  attribute :words, :integer, writable: false
  attribute :author_id, :integer, only: [:filterable]
  attribute :live, :boolean, only: [:readable] do
    @object.live?
  end
  extra_attribute :minutes, :integer do
    ReadingTime.new([@object]).total
  end

  belongs_to :author

  filter :live, :boolean, aliases: [:published] do
    eq do |scope, value|
      scope.where(status: value ? 'published' : 'draft')
    end
  end

  before_attributes :strip_title

  sig { params(attributes: T.untyped).void }
  def strip_title(attributes)
    attributes[:title] = attributes[:title].strip if attributes[:title]
  end
end
