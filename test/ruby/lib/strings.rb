# frozen_string_literal: true

s = 'Hello, Wörld'
p s.length, s.upcase, s.reverse, s[0], s[-1], s[0, 5], s[0..4], s[7..], s[99], s.index('W')
p s.sub('l', 'L'), s.gsub('l', 'L'), s.gsub(/[eo]/) { |m| m.upcase }, s.gsub(/(\w)l/, '<\1>'), s.tr('lo', '01'), s.delete('l')
p s =~ /W/, s.match?(/x/), s.match(/(?<first>\w+), (?<second>\S+)/)[:second], s.scan(/l+/), s.start_with?('Hell'), s.end_with?('d', 'x')
p 'a,b,,c,,'.split(','), ' a  b '.split, 'abc'.split(''), 'a1b2'.split(/\d/), 'a,b,c'.split(',', 2), 'k=v=w'.partition('=')
p 'abc'.succ, 'az'.succ, 'zz'.succ, 'a9'.succ, 'abc' <=> 'abd', 'a' * 3, 'abc'.include?('bc'), 'abc'.each_char.to_a
p '12abc'.to_i, 'abc'.to_i, '3.7x'.to_f, '0x1f'.hex, '1_000'.to_i, ' 42 '.strip.to_i, 'ff'.to_i(16)
p "tab\t\"quote\" \\ \e[0m \u00e9 #{'#'}{x}", :"odd sym", :ok?, 'it''s'
puts format('%05d|%-6s|%6s|%.2f|%x|%+d|%%|%s', 42, 'ab', 'cd', 3.14159, 255, 5, nil)
puts format('%<a>03d %{b} %<c>s', a: 7, b: 'bee', c: [1, nil])
puts '%s and %p' % ['str', 'str']
puts 'abc'.center(9, '*'), 'abc'.ljust(5, '.') + '|', 'abc'.rjust(5) + '|'
text = <<~DOC
  Indented
    more #{1 + 1}
  back\tslash \\ `tick` ${x}
DOC
puts text
p text.lines.map(&:chomp), text.each_line.count
raw = <<~'RAW'
  no #{interp} \n here
RAW
puts raw
p 'CamelCaseString'.gsub(/([A-Z])/) { "_#{$1.downcase}" }.sub(/^_/, '')
p 'line1
line2' =~ /^line2$/, "a\nb".match?(/\Ab/), "x\n".match?(/x\Z/), "x\n".match?(/x\z/)
p 'éa'.unicode_normalize(:nfd).length, 'ÀB'.downcase, 'straße'.upcase, 'abc'.bytes, 'é'.bytesize
p 'snake_case_word'.split('_').map(&:capitalize).join(' '), 'abc'.freeze.frozen?, 'b'.between?('a', 'c'), 'abc'.hash == 'abc'.hash
p 'ab12cd'[/\d+/], 'ab12cd'[/([a-z]+)(\d+)/, 2], 'x-y_z'.tr('-_', '  '), 'hello world'.capitalize, 'a-b'.tr('a-y', 'b-z')
p 'abc'.eql?('abc'), 'abc'.casecmp?('ABC'), 'title'.slice(0, 2), 'aXbXc'.rpartition('X')
p 1.to_s + '1', 1.5.to_s, 100.0.to_s
p nil.to_s, nil.to_a, nil.inspect, :upcase.to_proc.call('x'), "\0\x01\a"
