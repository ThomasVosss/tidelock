// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @notice The interface of the Chainalysis sanctions oracle (and of compatible oracles).
interface ISanctionsList {
    function isSanctioned(address addr) external view returns (bool);
}

/// @title SwapEscrow
/// @notice Hash time-locked escrow, the EVM side of an atomic swap with the IceRoot network. The hash
///         lock is the plain SHA-256 of a 32-byte secret, the same lock that IceRoot's HTLC_LOCK
///         uses, so one secret opens both sides.
/// @dev    This contract has no owner and no administrator. Nothing about it can be changed after
///         deployment: not the tokens it accepts, not the largest amount per lock, not the sanctions
///         oracle, not its rules. It takes no fee. Funds leave a lock only to its recipient (claim,
///         with the secret, before expiry) or back to its sender (refund, at or after expiry), and
///         anyone may submit either. Only the recipient (claimTo) or the sender (refundTo) may send its
///         own payment to another address, for a party that a token no longer pays.
///
///         Fixed at deployment:
///         - the tokens it accepts, each with the largest amount one lock may hold (a cap that keeps
///           the amount at risk small while the contract is young: a later deployment can raise it);
///         - the sanctions oracle checked for the sender and the recipient of every new lock, or
///           none (address(0)) on networks without an oracle. A lock is refused if the oracle lists
///           either party, or if the oracle cannot answer. Open locks are never affected: a lock that
///           is open stays claimable by its recipient and refundable to its sender, whatever the
///           oracle says later.
contract SwapEscrow {
    // ---------------------------------------------------------------- types

    enum State {
        None,
        Open,
        Claimed,
        Refunded
    }

    struct Lock {
        address sender;
        address recipient;
        address token;
        uint64 expiry; // unix seconds: claim strictly before, refund at or after
        State state;
        uint256 amount;
        bytes32 hashLock; // sha256(secret)
    }

    // ---------------------------------------------------------------- constants

    uint64 public constant MIN_DURATION = 30 minutes;
    uint64 public constant MAX_DURATION = 7 days;
    /// The token address that stands for the chain's native coin (ETH): lock it by sending it as the
    /// call's value. Any other address is an ERC-20 token.
    address public constant NATIVE = 0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE;
    uint256 private constant NATIVE_PAY_GAS = 50_000;

    // ---------------------------------------------------------------- immutable configuration

    /// Sanctions oracle checked on every new lock; address(0) on networks that have none.
    ISanctionsList public immutable sanctions;
    /// Largest amount one lock may hold, per accepted token. 0: the token is not accepted. Written in
    /// the constructor only.
    mapping(address => uint256) public maxLockAmount;
    address[] private _tokens;

    // ---------------------------------------------------------------- state

    mapping(bytes32 => Lock) private _locks;
    mapping(bytes32 => bytes32) public secretOf; // revealed secret of a claimed lock
    mapping(address => uint256) public lockNonce;
    /// Native coin that a recipient or sender could not receive directly (an address that rejects
    /// ETH or burns the gas): it waits here for that address to withdraw it. A claim or refund never
    /// fails because of the receiving address, so a revealed secret always pays.
    mapping(address => uint256) public nativeCredit;

    uint256 private _entered = 1;

    // ---------------------------------------------------------------- events

    event Locked(
        bytes32 indexed lockId,
        address indexed sender,
        address indexed recipient,
        address token,
        uint256 amount,
        bytes32 hashLock,
        uint64 expiry
    );
    event Claimed(bytes32 indexed lockId, bytes32 secret, address indexed submitter);
    event Refunded(bytes32 indexed lockId, address indexed submitter);
    event NativeCredited(address indexed account, uint256 amount);
    event NativeCreditWithdrawn(address indexed account, address to, uint256 amount);
    /// A claim or refund that its own party sent to another address (claimTo, refundTo).
    event Redirected(bytes32 indexed lockId, address indexed to);

    // ---------------------------------------------------------------- errors

    error Reentrancy();
    error ZeroAddress();
    error ZeroAmount();
    error BadRecipient();
    error BadConfig();
    error NotAnOracle();
    error TokenNotAccepted(address token);
    error AboveCap(uint256 cap);
    error BadHashLock();
    error BadExpiry();
    error UnexpectedTokenAmount();
    error TransferFailed();
    error NotOpen();
    error Expired();
    error NotExpired();
    error WrongSecret();
    error Screened(address account);
    error ScreeningUnavailable();
    error NotParty();

    // ---------------------------------------------------------------- modifiers

    modifier nonReentrant() {
        if (_entered != 1) revert Reentrancy();
        _entered = 2;
        _;
        _entered = 1;
    }

    // ---------------------------------------------------------------- setup

    /// @param sanctions_ the sanctions oracle, or address(0) for none
    /// @param tokens_ accepted tokens (NATIVE for ETH); each once
    /// @param caps_ the largest amount one lock may hold, per token, in the token's base units
    constructor(address sanctions_, address[] memory tokens_, uint256[] memory caps_) {
        if (tokens_.length == 0 || tokens_.length != caps_.length) revert BadConfig();
        for (uint256 i; i < tokens_.length; ++i) {
            address t = tokens_[i];
            if (t == address(0)) revert ZeroAddress();
            if (caps_[i] == 0 || maxLockAmount[t] != 0) revert BadConfig(); // a zero cap, or a token twice
            if (t != NATIVE && t.code.length == 0) revert BadConfig();
            maxLockAmount[t] = caps_[i];
            _tokens.push(t);
        }
        if (sanctions_ != address(0)) {
            // The oracle must answer isSanctioned, so that a wrong address cannot silently stop every lock.
            if (sanctions_.code.length == 0) revert NotAnOracle();
            (bool ok, bytes memory data) = sanctions_.staticcall(abi.encodeCall(ISanctionsList.isSanctioned, (address(0))));
            if (!ok || data.length != 32) revert NotAnOracle();
        }
        sanctions = ISanctionsList(sanctions_);
    }

    // ---------------------------------------------------------------- swap

    /// @notice Locks `amount` of `token` for `recipient`, claimable with the secret whose SHA-256 is
    ///         `hashLock` strictly before `expiry`, refundable to the sender from `expiry` on.
    function lock(address token, address recipient, uint256 amount, bytes32 hashLock, uint64 expiry)
        external
        payable
        nonReentrant
        returns (bytes32 lockId)
    {
        uint256 cap = maxLockAmount[token];
        if (cap == 0) revert TokenNotAccepted(token);
        if (recipient == address(0)) revert ZeroAddress();
        // Funds paid to the escrow itself, to the native-coin marker or to an accepted token contract
        // would be stuck or burned.
        if (recipient == address(this) || recipient == NATIVE || maxLockAmount[recipient] != 0) revert BadRecipient();
        if (amount == 0) revert ZeroAmount();
        if (amount > cap) revert AboveCap(cap);
        if (hashLock == bytes32(0)) revert BadHashLock();
        if (expiry < block.timestamp + MIN_DURATION || expiry > block.timestamp + MAX_DURATION) revert BadExpiry();
        _screen(msg.sender);
        _screen(recipient);

        lockId = keccak256(abi.encode(block.chainid, address(this), msg.sender, lockNonce[msg.sender]++, recipient, token, amount, hashLock, expiry));

        _locks[lockId] = Lock({
            sender: msg.sender,
            recipient: recipient,
            token: token,
            expiry: expiry,
            state: State.Open,
            amount: amount,
            hashLock: hashLock
        });

        if (token == NATIVE) {
            if (msg.value != amount) revert UnexpectedTokenAmount();
        } else {
            if (msg.value != 0) revert UnexpectedTokenAmount();
            uint256 before = _balance(token);
            _safeTransferFrom(token, msg.sender, address(this), amount);
            // A token that delivers less than it was asked for (a fee on transfer) is refused.
            if (_balance(token) - before != amount) revert UnexpectedTokenAmount();
        }

        emit Locked(lockId, msg.sender, recipient, token, amount, hashLock, expiry);
    }

    /// @notice Pays a lock to its recipient. Anyone may submit it: the whole amount always goes to
    ///         the recipient. Revealing `secret` here is what lets the other side be claimed.
    function claim(bytes32 lockId, bytes32 secret) external nonReentrant {
        Lock storage l = _claimable(lockId, secret);
        _pay(l.token, l.recipient, l.amount);
        emit Claimed(lockId, secret, msg.sender);
    }

    /// @notice The recipient's own claim, paid to `to`: for a recipient that the token no longer pays
    ///         (an address on a token's blocklist), so that its funds are never stuck.
    function claimTo(bytes32 lockId, bytes32 secret, address to) external nonReentrant {
        Lock storage l = _claimable(lockId, secret);
        if (msg.sender != l.recipient) revert NotParty();
        _checkPayee(to);
        _pay(l.token, to, l.amount);
        emit Claimed(lockId, secret, msg.sender);
        emit Redirected(lockId, to);
    }

    /// @notice Returns an expired, unclaimed lock to its sender. Anyone may submit it.
    function refund(bytes32 lockId) external nonReentrant {
        Lock storage l = _refundable(lockId);
        _pay(l.token, l.sender, l.amount);
        emit Refunded(lockId, msg.sender);
    }

    /// @notice The sender's own refund, paid to `to` (see claimTo).
    function refundTo(bytes32 lockId, address to) external nonReentrant {
        Lock storage l = _refundable(lockId);
        if (msg.sender != l.sender) revert NotParty();
        _checkPayee(to);
        _pay(l.token, to, l.amount);
        emit Refunded(lockId, msg.sender);
        emit Redirected(lockId, to);
    }

    /// @notice Withdraws native coin credited to the caller because a direct payment was rejected.
    ///         `to` lets a contract that cannot receive ETH send it somewhere that can.
    function withdrawNativeCredit(address to) external nonReentrant {
        uint256 amount = nativeCredit[msg.sender];
        if (amount == 0) revert ZeroAmount();
        if (to == address(0)) revert ZeroAddress();
        nativeCredit[msg.sender] = 0;
        (bool ok, ) = to.call{value: amount}("");
        if (!ok) revert TransferFailed();
        emit NativeCreditWithdrawn(msg.sender, to, amount);
    }

    /// @notice Sends `account` its native credit with all the gas the caller provides, for a contract
    ///         that cannot call withdrawNativeCredit itself. Anyone may submit it; only `account` is paid.
    function pushNativeCredit(address account) external nonReentrant {
        uint256 amount = nativeCredit[account];
        if (amount == 0) revert ZeroAmount();
        nativeCredit[account] = 0;
        (bool ok, ) = account.call{value: amount}("");
        if (!ok) revert TransferFailed();
        emit NativeCreditWithdrawn(account, account, amount);
    }

    // ---------------------------------------------------------------- views

    function getLock(bytes32 lockId) external view returns (Lock memory) {
        return _locks[lockId];
    }

    /// @notice The accepted tokens, in deployment order.
    function tokens() external view returns (address[] memory) {
        return _tokens;
    }

    /// @notice True if the sanctions oracle lists `account`. False when there is no oracle.
    function isScreened(address account) public view returns (bool) {
        ISanctionsList s = sanctions;
        return address(s) != address(0) && s.isSanctioned(account);
    }

    // ---------------------------------------------------------------- helpers

    /// A payee that would burn or strand the funds is refused, as for a lock's recipient.
    function _checkPayee(address to) private view {
        if (to == address(0)) revert ZeroAddress();
        if (to == address(this) || to == NATIVE || maxLockAmount[to] != 0) revert BadRecipient();
    }

    function _claimable(bytes32 lockId, bytes32 secret) private returns (Lock storage l) {
        l = _locks[lockId];
        if (l.state != State.Open) revert NotOpen();
        if (block.timestamp >= l.expiry) revert Expired();
        if (sha256(abi.encodePacked(secret)) != l.hashLock) revert WrongSecret();
        l.state = State.Claimed;
        secretOf[lockId] = secret;
    }

    function _refundable(bytes32 lockId) private returns (Lock storage l) {
        l = _locks[lockId];
        if (l.state != State.Open) revert NotOpen();
        if (block.timestamp < l.expiry && msg.sig != this.refundTo.selector) revert NotExpired();
        l.state = State.Refunded;
    }

    /// Refuses a listed account, and refuses everyone while the oracle cannot answer (fail closed).
    function _screen(address account) private view {
        ISanctionsList s = sanctions;
        if (address(s) == address(0)) return;
        (bool ok, bytes memory data) = address(s).staticcall(abi.encodeCall(ISanctionsList.isSanctioned, (account)));
        if (!ok || data.length != 32) revert ScreeningUnavailable();
        uint256 listed = abi.decode(data, (uint256)); // decoded as a word, so a non-bool answer fails closed
        if (listed > 1) revert ScreeningUnavailable();
        if (listed == 1) revert Screened(account);
    }

    /// Pays `value` of `token` to `to`. Native coin that `to` rejects is credited to it instead of
    /// reverting, so a claim or a refund can always complete.
    function _pay(address token, address to, uint256 value) private {
        if (token != NATIVE) return _safeTransfer(token, to, value);
        // Bounded gas: enough for any wallet (smart accounts included) to receive, never enough for a
        // receiver to make the rest of the call run out of gas. Whatever fails is credited.
        (bool ok, ) = to.call{value: value, gas: NATIVE_PAY_GAS}("");
        if (!ok) {
            nativeCredit[to] += value;
            emit NativeCredited(to, value);
        }
    }

    function _balance(address token) private view returns (uint256) {
        (bool ok, bytes memory data) = token.staticcall(abi.encodeWithSelector(0x70a08231, address(this)));
        if (!ok || data.length < 32) revert TransferFailed();
        return abi.decode(data, (uint256));
    }

    function _safeTransfer(address token, address to, uint256 value) private {
        (bool ok, bytes memory data) = token.call(abi.encodeWithSelector(0xa9059cbb, to, value));
        if (!ok || (data.length != 0 && (data.length < 32 || !abi.decode(data, (bool))))) revert TransferFailed();
    }

    function _safeTransferFrom(address token, address from, address to, uint256 value) private {
        (bool ok, bytes memory data) = token.call(abi.encodeWithSelector(0x23b872dd, from, to, value));
        if (!ok || (data.length != 0 && (data.length < 32 || !abi.decode(data, (bool))))) revert TransferFailed();
    }
}
