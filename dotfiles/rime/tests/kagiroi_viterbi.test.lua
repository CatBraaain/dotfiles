package.path = "lua/?.lua;" .. package.path

local Viterbi = require("kagiroi/kagiroi_viterbi")
local viterbi = Viterbi.new({})
viterbi.matrix_cache_pair_limit = 4
viterbi:clear()

local queries = 0
viterbi.query_matrix = function(right_id, left_id)
    queries = queries + 1
    if left_id == 99 then return math.huge end
    return right_id - left_id
end

assert(viterbi:_get_matrix_cost(1, 1) == 0)
assert(viterbi:_get_matrix_cost(1, 99) == math.huge)
assert(viterbi:_get_matrix_cost(2, 1) == 1)
assert(viterbi:_get_matrix_cost(2, 2) == 0)
assert(viterbi:_get_matrix_cost(1, 1) == 0)
assert(viterbi:_get_matrix_cost(1, 99) == math.huge)
assert(queries == 4, "zero and missing connections should hit the cache")

assert(viterbi:_get_matrix_cost(3, 1) == 2)
assert(viterbi.matrix_cache:get(2) == nil, "adding a fifth pair should evict the least-recent row")
assert(viterbi:_get_matrix_cost(1, 99) == math.huge)
assert(queries == 5, "the recently used row should remain cached")

viterbi:clear()
for left_id = 1, 4 do
    assert(viterbi:_get_matrix_cost(1, left_id) == 1 - left_id)
end
assert(viterbi:_get_matrix_cost(1, 5) == -4)
assert(viterbi:_get_matrix_cost(1, 5) == -4)
assert(queries == 11, "a row that fills the budget should not cache further pairs")
assert(viterbi:_get_matrix_cost(1, 1) == 0)
assert(queries == 11, "the row should retain the pairs already cached")

print("Kagiroi matrix cache tests passed")
