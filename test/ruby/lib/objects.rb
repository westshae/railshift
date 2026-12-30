# frozen_string_literal: true

module Greets
  def greet = "#{prefix} #{name}"
  def prefix = 'Hi'
end

class Animal
  include Comparable
  include Greets
  @@count = 0
  @kinds = []

  class << self
    attr_reader :kinds

    def create(*args, **kw) = new(*args, **kw)
  end

  attr_accessor :name, :age

  def self.count = @@count

  def self.inherited(sub)
    super
    (@kinds ||= []) << sub.name
  end

  def initialize(name, age: 1)
    @name = name
    @age = age
    @@count += 1
  end

  def <=>(other) = age <=> other.age

  def speak(loud: false)
    out = sound
    loud ? out.upcase : out
  end

  def sound = '...'

  def method_missing(name, *args)
    if name.to_s.start_with?('can_')
      "#{self.name} can #{name.to_s.sub('can_', '')} #{args.inspect}"
    else
      super
    end
  end

  def respond_to_missing?(name, include_private = false) = name.to_s.start_with?('can_') || super
end

class Dog < Animal
  def initialize(name, breed = 'mutt', **opts)
    super(name, **opts)
    @breed = breed
  end

  def sound = "woof #{@breed}"

  def speak(loud: false)
    "#{super} (dog)"
  end

  def prefix = "#{super}, dog"

  private

  def secret = 1
end

Point = Struct.new(:x, :y) do
  def dist = Math.sqrt((x * x) + (y * y))
  def +(other) = Point.new(x + other.x, y + other.y)
end

class Stack
  include Enumerable

  def initialize(*items) = @items = items

  def each(&block)
    @items.each(&block)
    self
  end
end

class AppError < StandardError
  def initialize(msg = 'default app error') = super
end

class CodeError < AppError
  attr_reader :code

  def initialize(code)
    @code = code
    super("code #{code}")
  end
end

d = Dog.new('Rex', age: 4)
a = Animal.create('Cat', age: 2)
puts d.speak, d.speak(loud: true), a.speak, d.greet, a.greet
p Animal.count, Animal.kinds, Dog.kinds
p d > a, [d, a].min.name, d.clamp(a, a).name
p d.can_run(1, 2), d.respond_to?(:can_fly), d.respond_to?(:fly)
begin
  d.fly
rescue NoMethodError => e
  puts e.message[0, 25]
end
p d.is_a?(Animal), d.instance_of?(Animal), Dog.superclass, Dog.ancestors.include?(Greets), d.class.name, Dog < Animal
d.name = 'Max'
d.age += 1
p d.name, d.age, d.send(:secret), d.public_send(:name)
pt = Point.new(3, 4)
p pt, Point.new(1, 1).dist, pt + Point.new(1, 1), pt == Point.new(3, 4), pt.to_a, pt.to_h
x, y = *pt
p x, y
st = Stack.new(3, 1, 2)
p st.sort, st.map { |v| v * 2 }, st.include?(2), st.reduce(:+), st.first, st.min, st.each_slice(2).to_a, st.to_a
[AppError, -> { raise CodeError, 7 }, -> { raise AppError }, -> { raise AppError, 'custom' }].drop(1).each do |f|
  f.call
rescue CodeError => e
  p [e.class, e.message, e.code]
rescue AppError => e
  p [e.class, e.message, e.is_a?(StandardError)]
end
counter = 0
add = ->(n = 1, by: 1) { counter += n * by }
add.call
add.(5, by: 2)
add[3]
p counter
compose = method(:Integer) >> ->(v) { v + 1 }
p compose.call('41')
p [1, 2, 3].map(&10.method(:+)), %w[1 2].map(&:to_i)
p defined?(@nope), defined?(String), [nil, false, 0, '', []].map { |v| v ? 1 : 0 }

module Util
  module_function

  def twice(x) = x * 2
  def quad(x) = twice(twice(x))
end

def top_level(a, b: 2, &blk) = blk ? blk.call(a, b) : [a, b]

class Fwd
  def target(a, *rest, k: 0, &blk) = [a, rest, k, blk&.call]
  def go(...) = target(...)
end

p Util.quad(3), top_level(1), top_level(1, b: 5), top_level(4) { |a, b| a * b }
p Fwd.new.go(1, 2, 3, k: 4), Fwd.new.go(1) { :blk }
n = 0
r = loop do
  n += 1
  next if n < 3
  break n * 10 if n > 4
end
p r, 17.0 / 2, "#{3.0 * 2} #{4.0 / 2}"
p Comparable.instance_of?(Module), Animal.new('z') == Animal.new('q')
