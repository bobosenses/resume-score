'use strict';

function ids(value) {
    if (Array.isArray(value)) return value.map(String).filter(Boolean);
    if (!value) return [];
    var raw = String(value).trim();
    // 只有看起来是 JSON 数组时才当 JSON 解析; 解析失败说明配置本身写坏了, 必须留下痕迹,
    // 否则会被分隔符解析成一堆带方括号的假节点 id
    if (raw.charAt(0) === '[') {
        try {
            var parsed = JSON.parse(raw);
            if (Array.isArray(parsed)) return parsed.map(String).filter(Boolean);
            console.warn('[kb-context] acceptedNodeIds 不是数组, 退回分隔符解析: ' + raw.slice(0, 120));
        } catch (error) {
            console.warn('[kb-context] acceptedNodeIds JSON 解析失败, 退回分隔符解析: ' + error.message + ' raw=' + raw.slice(0, 120));
        }
    }
    return raw.split(/[,，;；\s]+/).map(function(item) { return item.trim(); }).filter(Boolean);
}

async function buildKbContext(pool, config, acceptedProducts, acceptedFunctions) {
    var dimensions = config.dimensions || {};
    var industryIds = ids((dimensions.industry || {}).acceptedNodeIds);
    var industries = [];
    if (industryIds.length) {
        var [industryRows] = await pool.query(
            'SELECT id,name,code,description FROM industry WHERE id IN (?)', [industryIds],
        );
        var found = new Set(industryRows.map(function(item) { return String(item.id); }));
        var missing = industryIds.filter(function(id) { return !found.has(id); });
        if (missing.length) throw new Error('kbContext缺少正式行业节点: ' + missing.join(','));
        industries = industryRows.map(function(item) {
            return { id: String(item.id), name: item.name, code: item.code, description: item.description };
        });
    }
    var productIds = ids((dimensions.product || {}).acceptedNodeIds);
    var functionIds = ids((dimensions.function || {}).acceptedNodeIds);
    var productFound = new Set((acceptedProducts || []).map(function(item) { return String(item.id); }));
    var functionFound = new Set((acceptedFunctions || []).map(function(item) { return String(item.id); }));
    var missingProducts = productIds.filter(function(id) { return !productFound.has(id); });
    var missingFunctions = functionIds.filter(function(id) { return !functionFound.has(id); });
    if (missingProducts.length || missingFunctions.length) {
        throw new Error('kbContext缺少正式节点: products=' + missingProducts.join(',')
            + ' functions=' + missingFunctions.join(','));
    }
    var products = (acceptedProducts || []).map(function(item) {
            return { id: String(item.id), name: item.name, parent: item.category || null };
        });
    var functions = (acceptedFunctions || []).map(function(item) {
            return { id: String(item.id), name: item.name, parent: item.function_level1 || null };
        });
    var knownIds = new Set(products.concat(functions, industries).map(function(item) { return String(item.id); }));
    var rawRelations = Array.isArray(config.allowedRelations) ? config.allowedRelations : [];
    var allowedRelations = rawRelations.filter(function(relation) {
        return relation && knownIds.has(String(relation.from)) && knownIds.has(String(relation.to))
            && ['allowed_adjacent', 'parent_only', 'sibling_l2'].includes(String(relation.type));
    });
    if (allowedRelations.length !== rawRelations.length) throw new Error('kbContext包含无效关系');
    return {
        products: products,
        functions: functions,
        industries: industries,
        allowedRelations: allowedRelations,
    };
}

module.exports = { buildKbContext, ids };
