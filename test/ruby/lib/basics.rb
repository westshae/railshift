# frozen_string_literal: true

class Basics
  LIMIT = 3
  attr_reader :log

  def initialize(name, tags: [], **rest)
    @name = name
    @tags = tags
    @rest = rest
    @log = []
  end

  # Early return out of a block returns from the method.
  def first_even(list)
    list.each { |x| return x if x.even? }
    nil
  end

  def until_big(list)
    r = list.each do |x|
      break x * 10 if x > LIMIT
    end
    r
  end

  def skip(list)
    list.map do |x|
      next if x == 2
      next :three if x == 3

      x
    end
  end

  def zero_is_truthy(n, s)
    a = n ? 'yes' : 'no'
    b = s || 'fallback'
    z = nil
    c = z || n
    [a, b, c, (n && s), !n]
  end

  def division = [7 / 2, -7 / 2, 7 % -3, -7 % 3, 7.fdiv(2), 2**10, 7.0 / 2]

  def opt(a, b = a * 2, *others, c: b + 1, **kw, &blk)
    r = [a, b, others, c, kw]
    r << blk.call(a) if blk
    r
  end

  def yielder
    return :none unless block_given?

    yield(1, 2) + yield([3, 4])
  end

  def safe(x) = x&.length&.succ

  def rescue_flow(kind)
    @log << :start
    raise ArgumentError, 'bad arg' if kind == :arg
    raise KeyError if kind == :key
    raise 'plain' if kind == :plain

    Integer('zz') if kind == :int
    :ok
  rescue ArgumentError, KeyError => e
    "#{e.class}: #{e.message}"
  rescue StandardError => e
    "std #{e.message}"
  else
    :else_value
  ensure
    @log << :done
  end

  def nested_ensure
    [1, 2].each do |i|
      begin
        return i
      ensure
        @log << "e#{i}"
      end
    end
  end

  def assigns
    a, (b, c), *d = 1, [2, 3], 4, 5
    a, b = b, a
    h = Hash.new { |hash, k| hash[k] = k.to_s * 2 }
    h[:x] ||= 9
    h[:y] += 'z'
    n = nil
    n ||= 5
    n += 1
    n &&= n * 2
    first, second = [10]
    [a, b, c, d, h, n, first, second]
  end

  def loops
    i = 0
    out = []
    while i < 6
      i += 1
      next if i.odd?
      break if i > 4

      out << i
    end
    out << i until out.size > 3
    out
  end

  def case_it(x)
    case x
    when 1, 2 then 'low'
    when 3..5 then 'mid'
    when String then "s:#{x}"
    when /never/ then 'x'
    when nil then 'nil'
    when ->(v) { v.respond_to?(:each) } then 'list'
    else 'other'
    end
  end

  def symbols_case(x)
    r = case x
        when :a then 1
        when :b, :c then 2
        end
    r.inspect
  end

  def conditional_value(x)
    y = if x > 1
          z = x * 2
          z + 1
        elsif x.zero?
          'zero'
        end
    y.inspect
  end

  def mutate(s)
    t = s.dup
    t << '!'
    t.upcase!
    t.gsub!('A', 'b')
    t
  end

  def to_s = "Basics(#{@name}, #{@tags.inspect}, #{@rest})"

  def ==(other) = other.is_a?(Basics) && to_s == other.to_s

  def <=>(other) = to_s <=> other.to_s
end

b = Basics.new('n', tags: %w[x y], extra: 1)
puts b
p b.first_even([1, 3, 4, 6]), b.first_even([1])
p b.until_big([1, 5, 9]), b.until_big([1])
p b.skip([1, 2, 3, 4])
p b.zero_is_truthy(0, '')
p b.zero_is_truthy(nil, nil)
p b.division
p b.opt(1), b.opt(1, 5, 6, 7, c: 0, z: 9), b.opt(2) { |v| v * 100 }
p b.yielder, b.yielder { |x, y| x * y }
p b.safe('abc'), b.safe(nil)
p %i[arg key plain int none].map { |k| b.rescue_flow(k) }
p b.log.size
p b.nested_ensure, b.log.last
p b.assigns
p b.loops
p [1, 4, 'q', nil, [1], :zz, 2.5].map { |x| b.case_it(x) }
p %i[a c d].map { |x| b.symbols_case(x) }
p [3, 0, 1].map { |x| b.conditional_value(x) }
p b.mutate('ada')
p b == Basics.new('n', tags: %w[x y], extra: 1), b != Basics.new('m')
puts [1, [2, [nil, 3]]], nil
puts 'multi
line', "tab\there", 'sq#{no}', "a#{1 + 1}b#{nil}c#{:sym}"
