# typed: strict
# frozen_string_literal: true

require 'sorbet-runtime'

class Money < T::Struct
  extend T::Sig

  const :amount, Integer
  const :currency, String, default: 'USD'
  prop :note, T.nilable(String)
  const :tags, T::Array[String], factory: -> { [] }

  sig { params(other: Money).returns(Money) }
  def add(other)
    Money.new(amount: amount + other.amount, currency: currency, note: other.note || note)
  end

  sig { returns(String) }
  def to_s = "#{amount / 100}.#{(amount % 100).to_s.rjust(2, '0')} #{currency}"
end

class Suit < T::Enum
  enums do
    Spades = new
    Hearts = new('h')
  end

  extend T::Sig

  sig { returns(T::Boolean) }
  def red?
    case self
    when Spades then false
    when Hearts then true
    else T.absurd(self)
    end
  end
end

module Priced
  extend T::Sig
  extend T::Helpers
  interface!

  sig { abstract.returns(Integer) }
  def price; end
end

class Cart
  extend T::Sig
  include Priced

  sig { returns(T::Array[Money]) }
  attr_reader :lines

  sig { params(lines: T::Array[Money], label: T.nilable(String)).void }
  def initialize(lines, label: nil)
    @lines = T.let(lines, T::Array[Money])
    @label = T.let(label, T.nilable(String))
    @cache = T.let({}, T::Hash[String, Integer])
  end

  sig { override.returns(Integer) }
  def price
    @lines.sum(&:amount)
  end

  sig { returns(T.nilable(Money)) }
  def biggest
    @lines.max_by(&:amount)
  end

  sig { params(by: Integer).returns(T::Array[Integer]) }
  def scaled(by)
    @lines.map { |l| l.amount * by }
  end

  sig { params(n: Integer).returns(Integer) }
  def half(n)
    n / 2
  end

  sig { returns(String) }
  def label
    T.must(@label).upcase
  end

  sig { params(key: String, blk: T.proc.params(k: String).returns(Integer)).returns(Integer) }
  def cached(key, &blk)
    @cache[key] ||= blk.call(key)
  end

  sig { params(x: T.any(Integer, String)).returns(String) }
  def describe(x)
    x.is_a?(Integer) ? "int #{x + 1}" : "str #{x.length}"
  end
end

m = Money.new(amount: 1250)
n = Money.new(amount: 99, note: 'tip')
puts m, m.add(n), m.add(n).note.inspect, m.tags.inspect
m.note = 'changed'
p m.note, m.serialize, Money.from_hash({ 'amount' => 5 }).amount
c = Cart.new([m, n], label: 'groceries')
p c.price, T.must(c.biggest).amount, c.scaled(3), c.half(-7), c.label, c.lines.length
p c.cached('abc') { |k| k.length }, c.cached('abc') { |_k| 99 }
p c.describe(4), c.describe('four'), Cart.new([]).biggest
p Suit::Spades.serialize, Suit::Hearts.red?, Suit.deserialize('h') == Suit::Hearts, Suit.values.size, Suit::Spades.red?
begin
  Cart.new([]).label
rescue TypeError => e
  puts e.message.lines.first
end
begin
  Money.new(currency: 'EUR')
rescue ArgumentError => e
  puts e.message.lines.first
end
p T.cast(5, Integer) + 1, T.unsafe('x').upcase

class Order < T::Struct
  const :id, Integer
  const :total, Money
  const :suit, T.nilable(Suit)
  prop :meta, T::Hash[String, Integer], default: {}
  const :items, T::Array[Money], default: []
end

o = Order.new(id: 1, total: n, suit: Suit::Hearts, items: [m])
p o.serialize, n
o2 = Order.from_hash(o.serialize)
p o2.total.amount, o2.suit, o2.items.map(&:amount), o2.meta, o2 == o
p o.with(id: 2).id, Order.new(id: 1, total: n).meta.equal?(Order.new(id: 1, total: n).meta)
begin
  Money.new(amount: 'x')
rescue TypeError => e
  puts e.message.lines.first
end
begin
  m.amount = 3
rescue NoMethodError
  puts 'const has no setter'
end

module Findable
  extend T::Sig
  extend T::Helpers

  module ClassMethods
    extend T::Sig

    sig { params(id: Integer).returns(String) }
    def find(id) = "#{name}##{id}"
  end

  mixes_in_class_methods(ClassMethods)
end

class Row
  include Findable
  Ids = T.type_alias { T::Array[Integer] }
  extend T::Sig

  sig { params(ids: Ids, ratio: Float).returns(String) }
  def self.many(ids, ratio) = "#{ids.sum} #{ratio} #{ids.sum * ratio}"
end
p Row.find(3), Row.many([1, 2], 2.0)
begin
  Class.new { include Priced }.new.price
rescue NotImplementedError => e
  puts e.class
end
