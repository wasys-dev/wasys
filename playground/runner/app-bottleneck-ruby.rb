# SPDX-License-Identifier: MIT
require 'json'
require 'digest'

def emit_maps
  puts 'C3_MAP|' + JSON.generate({ process: 'ruby3', pid: Process.pid, raw: File.readlines('/proc/self/maps', chomp: true) })
end

emit_maps
puts 'C3_PHASE|ruby3|startup_complete'
puts 'C3_PHASE|ruby3|loop_begin'
n = 50_000
sum = 0
buckets = Hash.new(0)
(0...n).each do |i|
  sum += i.even? ? 3 * i : 5 * i
  buckets['k' + (i % 257).to_s] += i % 19
end
raise 'loop checksum' unless sum == 4_999_925_000 && buckets.values.sum == 449_956
puts 'C3_PHASE|ruby3|loop_complete'
puts 'C3_PHASE|ruby3|regex_begin'
text = 'wasys region probe ' * 256
matches = text.scan(/(region|probe)/).length
raise 'regex count' unless matches == 512
raise 'digest mismatch' unless Digest::SHA256.hexdigest('abc') == 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'
puts 'C3_PHASE|ruby3|regex_complete'
puts "RUBY_OK version=#{RUBY_VERSION} loops=#{n} sum=#{sum} buckets=#{buckets.values.sum} matches=#{matches} sha256=verified"
