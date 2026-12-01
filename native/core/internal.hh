// Helpers shared by the core's translation units. Not part of the public core
// API.
#pragma once

#include <functional>

#include "pdf_core.hh"

namespace qpdf_node::internal {

// Runs `work`, converting anything it throws into qpdf_node::Error.
void runGuarded(const std::function<void()>& work);

}  // namespace qpdf_node::internal
