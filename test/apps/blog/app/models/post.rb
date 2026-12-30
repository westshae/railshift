# typed: strict
# frozen_string_literal: true

class Post < ApplicationRecord
  class Status < T::Enum
    enums do
      Draft = new('draft')
      Published = new('published')
    end
  end

  belongs_to :author

  validates :title, presence: true, length: { maximum: 20 }

  before_save :count_words

  sig { returns(Status) }
  def state
    Status.deserialize(status)
  end

  sig { returns(T::Boolean) }
  def live?
    case state
    when Status::Published then true
    when Status::Draft then false
    else T.absurd(state)
    end
  end

  sig { params(limit: Integer).returns(T.nilable(String)) }
  def excerpt(limit = 10)
    text = body
    return if text.nil?

    text.length > limit ? "#{text[0, limit]}..." : text
  end

  private

  sig { void }
  def count_words
    self.words = body.to_s.split.size
  end
end
