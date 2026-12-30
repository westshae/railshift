# typed: strict
# frozen_string_literal: true

# Plain Ruby with strict signatures and a typed value object.
class ReadingTime
  extend T::Sig

  class Estimate < T::Struct
    const :minutes, Integer
    const :pace, Float, default: 200.0
    prop :label, T.nilable(String)
  end

  sig { params(posts: T::Array[Post]).void }
  def initialize(posts)
    @posts = T.let(posts, T::Array[Post])
    @cache = T.let({}, T::Hash[Integer, Estimate])
  end

  sig { params(post: Post).returns(Estimate) }
  def estimate(post)
    @cache[post.id] ||= Estimate.new(minutes: [post.words / 2, 1].max, label: post.title)
  end

  sig { returns(Integer) }
  def total
    @posts.sum { |post| estimate(post).minutes }
  end
end
