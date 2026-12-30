-- SPDX-License-Identifier: MIT
local n = 300000
print("C3_PHASE|lua54|startup_complete")
print("C3_PHASE|lua54|branch_table_begin")
local total = 0
local buckets = {}
for i = 1, n do
  if (i & 1) == 0 then
    total = total + 3 * i
  else
    total = total + 2 * i
  end
  local key = (i % 251) + 1
  buckets[key] = (buckets[key] or 0) + (i % 17)
end

local bucket_total = 0
for i = 1, 251 do
  bucket_total = bucket_total + (buckets[i] or 0)
end
assert(total == 112500450000, "branch/table total")
assert(bucket_total == 2399993, "table checksum")
print("C3_PHASE|lua54|branch_table_complete")

print("C3_PHASE|lua54|coroutine_begin")
local coroutine_total = 0
local co = coroutine.create(function()
  for i = 1, 3000 do
    coroutine.yield(i)
  end
  return 4501500
end)
for i = 1, 3000 do
  local ok, value = coroutine.resume(co)
  assert(ok and value == i, "coroutine yield")
end
local ok, result = coroutine.resume(co)
assert(ok and result == 4501500, "coroutine completion")
print("C3_PHASE|lua54|coroutine_complete")

print("LUA_OK version=" .. _VERSION .. " loops=" .. n .. " sum=" .. total ..
  " table_total=" .. bucket_total .. " coroutine=" .. result)
print("C3_PHASE|lua54|complete")
