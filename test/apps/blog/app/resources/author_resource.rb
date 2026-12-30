# typed: true
# frozen_string_literal: true

class AuthorResource < ApplicationResource
  attribute :name, :string
  attribute :active, :boolean, writable: false
  attribute :initials, :string, only: [:readable]

  has_many :posts
end
