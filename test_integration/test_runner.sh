#!/bin/bash

# Real Letta Integration Test Runner
# Handles port conflicts and cleanup before/after tests

set -e

TEST_DIR="/home/phr3d13/Projects/the_house/test_integration"
TEST_PORT_RANGE="9002-9010"

# Colors for output
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
NC='\033[0m' # No Color

echo -e "${YELLOW}==============================================${NC}"
echo -e "${YELLOW}Real Letta Integration Test Runner${NC}"
echo -e "${YELLOW}==============================================${NC}"

# Check if letta.js exists
if [ ! -f "/home/phr3d13/Projects/letta-code/letta.js" ]; then
    echo -e "${RED}Error: letta.js not found at /home/phr3d13/Projects/letta-code/letta.js${NC}"
    echo "Please ensure Letta Code is cloned and built."
    exit 1
fi

# Clean up any processes on test ports
echo -e "${YELLOW}Checking for processes on test ports...${NC}"
for port in $(seq 9002 9010); do
    pids=$(lsof -ti:$port 2>/dev/null || true)
    if [ -n "$pids" ]; then
        echo -e "${YELLOW}Found processes on port $port: $pids${NC}"
        # Check if they're Letta processes ( House orphans)
        for pid in $pids; do
            cmd=$(ps -p $pid -o args= 2>/dev/null || true)
            if [[ "$cmd" == *"letta.js server"* ]]; then
                echo -e "${YELLOW}Terminating Letta process $pid: $cmd${NC}"
                kill -9 $pid 2>/dev/null || true
            fi
        done
    fi
done

# Run the tests
echo -e "${GREEN}Running integration tests...${NC}"
echo ""

cd "$TEST_DIR"

# Run the test with proper environment
node --experimental-vm-modules run_real_integration.mjs

TEST_EXIT_CODE=$?

echo ""
echo -e "${YELLOW}==============================================${NC}"
echo -e "${YELLOW}Test Runner Complete${NC}"
echo -e "${YELLOW}==============================================${NC}"

# Final cleanup
echo -e "${YELLOW}Final cleanup...${NC}"
for port in $(seq 9002 9010); do
    pids=$(lsof -ti:$port 2>/dev/null || true)
    if [ -n "$pids" ]; then
        for pid in $pids; do
            cmd=$(ps -p $pid -o args= 2>/dev/null || true)
            if [[ "$cmd" == *"letta.js server"* ]]; then
                echo "$pid" | xargs -r kill -9 2>/dev/null || true
            fi
        done
    fi
done

echo -e "${GREEN}Cleanup complete${NC}"

exit $TEST_EXIT_CODE
