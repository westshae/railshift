# typed: strict
# frozen_string_literal: true

class Author < ApplicationRecord
  has_many :posts, dependent: :destroy

  validates :name, presence: true

  scope :active, -> { where(active: true) }

  # RBI column types flow in here: `name` is a String, not T.untyped.
  sig { returns(String) }
  def initials
    name.split.map { |part| part[0] }.join.upcase
  end

  sig { returns(Integer) }
  def word_count
    posts.sum(:words)
  end
end
