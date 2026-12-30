# frozen_string_literal: true

require 'set'

words = %w[banana apple cherry date fig apple]
p words.sort, words.uniq.size, words.tally, words.group_by(&:size)
p words.each_with_index.map { |w, i| "#{i}#{w[0]}" }
p words.sort_by { |w| [-w.size, w] }, words.min_by(&:size), words.max
p words.partition { |w| w.include?('a') }
p words.each_slice(4).to_a, words.each_cons(5).to_a.length
p (1..10).select(&:even?).sum, (1...4).to_a, (1..4).inject(:*), (1..4).reduce(10) { |a, b| a - b }
p ('a'..'e').to_a.reverse, [3, 1, 2].sort { |a, b| b <=> a }
p [1, nil, 2].compact, [[1, [2]], [3]].flatten, [[1, [2]], [3]].flatten(1), [1, 2] & [2], [1] | [2, 1], [1, 2, 2] - [2]
p [1, 2, 3, 4].each_with_object([]) { |x, acc| acc.unshift(x) }
p [[1, :a], [2, :b]].to_h, [1, 2].zip([3, 4]), [1, 2, 3].take_while { |x| x < 3 }
p [1, 2, 3][-1], [1, 2, 3][5], [1, 2, 3][0, 2], [1, 2, 3][1..], [1, 2, 3].first(2), [].first, [].sum, [].max
h = { 'a' => 1, b: 2, 3 => [4], nil => 0 }
p h, h['a'], h[:a], h[nil], h.keys, h.length
p h.map { |k, v| [k.to_s, v] }, h.select { |_k, v| v == 1 }, h.reject { |k, _| k.nil? }.size
p h.any? { |k, v| v == [4] }, h.find { |_k, v| v == 2 }, h.sort_by { |_, v| v.to_s }.first
p h.min_by { |_k, v| v.to_s }, h.sum { |_, v| v.is_a?(Integer) ? v : 0 }, h.count, h.to_a.last
p h.merge({ b: 5, c: 6 }) { |_k, a, b| a + b }, h.dig(3, 0), h.fetch(:zz, 'd'), h.key?(:b), h.invert[2]
p h.each_with_index.map { |(k, v), i| [i, k, v] }.last
p h.filter_map { |k, v| k if v == 2 }, h.transform_values(&:to_s), h.group_by { |_, v| v.class }.keys
d = { b: 1, a: 2 }
d[:c] = 3
d.delete(:b)
d[:b] = 4
p d, d.sort.to_h, d.sort_by { |k, _| k }.map(&:first), d.min_by(&:last), d.sum(&:last)
p d.each { |k, v| puts "#{k}=#{v}" }.size
d.each_pair { |pair| p pair }
d.map { |pair| p pair }
begin
  d.fetch(:nope)
rescue KeyError => e
  puts e.message
end
s = Set.new([3, 1, 3])
s << 2
s.add(1)
p s.size, s.include?(2), s.to_a.sort, s.map { |x| x + 1 }.sort
a = [1, 2]
b = a
b << 3
p a, a.equal?(b), a.dup.push(4).size, a.size
nested = Hash.new { |hash, key| hash[key] = [] }
nested[:x] << 1
nested[:x] << 2
p nested, nested.key?(:y)
p [0.1 + 0.2, 1.5e-7, 10.0 / 4, 3.7.floor, -3.7.truncate, 2.5.round, 3.14159.round(2), 1_000_000]
p [3, 1].minmax, [1, 2, 3, 4].each_slice(2).map(&:sum), %w[a b].cycle.first(3)
